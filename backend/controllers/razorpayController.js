import crypto from 'node:crypto'
import prisma from '../lib/prisma.js'
import {
  assertPaymentCheckoutSnapshotMatchesRequest,
  assertNoUnresolvedCheckoutPayment,
  calculateTotals,
  createPaymentCheckoutSnapshot,
  finalizeAwaitingPaymentOrder,
  finalizeOrderFromCart,
  lockCustomerCheckout,
} from './customerCommerceController.js'
import { normalizeCheckoutAddress } from '../services/checkoutAddress.js'
import {
  createRazorpayOrder as createProviderOrder,
  findRazorpayOrderByReceipt,
  verifyRazorpaySignature,
} from '../services/razorpayService.js'
import { queueShipment } from '../services/shipmentQueue.js'

const PAYMENT_CURRENCY = 'INR'

const requestIdempotencyKey = (req) => {
  const value = req.body?.idempotencyKey
  return typeof value === 'string' ? value.trim() : ''
}

const requestPaymentAttemptKey = (req) => {
  const value = req.body?.paymentAttemptKey
  return typeof value === 'string' ? value.trim() : ''
}

const receiptFor = (paymentAttemptKey, userId, storeId) => {
  const digest = crypto.createHash('sha256').update(`${storeId}:${userId}:${paymentAttemptKey}`).digest('hex').slice(0, 32)
  return `haston_${digest}`
}

const publicPaymentOrder = (payment, receipt) => ({
  paymentId: payment.id,
  orderId: payment.orderId,
  paymentAttemptKey: payment.paymentAttemptKey,
  razorpayOrderId: payment.providerOrderId,
  amount: Math.round(payment.amount * 100),
  currency: payment.currency,
  receipt,
})

const sanitizedProviderError = (error) => {
  const safeError = new Error('Unable to create Razorpay payment order')
  safeError.statusCode = error?.code === 'RAZORPAY_CONFIG_MISSING' ? 503 : 502
  return safeError
}

const paymentConflict = (message) => Object.assign(new Error(message), { statusCode: 409 })

const isSerializationConflict = (error) => error?.code === 'P2034'
  || (error?.code === 'P2010'
    && error?.meta?.driverAdapterError?.cause?.originalCode === '40001')

const legacyOrderKey = (orderId) => `legacy-order-${orderId}`

const normalizeExpectedCart = (value) => {
  if (!Array.isArray(value) || value.length === 0) {
    throw Object.assign(new Error('A non-empty expectedCart is required'), { statusCode: 400 })
  }
  const items = value.map((item) => {
    if (!item || typeof item !== 'object'
      || !Number.isSafeInteger(item.productId) || item.productId < 1
      || !Object.prototype.hasOwnProperty.call(item, 'variantId')
      || (item.variantId !== null && (!Number.isSafeInteger(item.variantId) || item.variantId < 1))
      || !Number.isSafeInteger(item.quantity) || item.quantity < 1) {
      throw Object.assign(new Error('expectedCart contains an invalid product, variant, or quantity'), { statusCode: 400 })
    }
    return {
      productId: item.productId,
      variantId: item.variantId,
      quantity: item.quantity,
    }
  }).sort((left, right) => (
    left.productId - right.productId
    || (left.variantId ?? 0) - (right.variantId ?? 0)
    || left.quantity - right.quantity
  ))
  for (let index = 1; index < items.length; index += 1) {
    if (items[index - 1].productId === items[index].productId
      && items[index - 1].variantId === items[index].variantId) {
      throw Object.assign(new Error('expectedCart contains duplicate product options'), { statusCode: 400 })
    }
  }
  return items
}

const assertExpectedCartMatches = (expectedCart, items) => {
  const actual = items.map((item) => ({
    productId: item.productId,
    variantId: item.variantId ?? null,
    quantity: item.quantity,
  })).sort((left, right) => (
    left.productId - right.productId
    || (left.variantId ?? 0) - (right.variantId ?? 0)
    || left.quantity - right.quantity
  ))
  if (JSON.stringify(actual) !== JSON.stringify(expectedCart)) {
    throw paymentConflict('The saved cart changed after synchronization; verify it again before checkout')
  }
}

const isTerminalPaymentStatus = (status) => ['FAILED', 'CANCELLED', 'REFUNDED'].includes(status)

const isRecoverableProviderCreationFailure = (payment) => payment.status === 'FAILED'
  && !payment.providerOrderId
  && !payment.providerPaymentId
  && !payment.orderId

const providerOrderMatches = (providerOrder, { receipt, amountInPaise, currency }) =>
  typeof providerOrder?.id === 'string'
  && providerOrder.receipt === receipt
  && Number(providerOrder.amount) === amountInPaise
  && providerOrder.currency === currency

const persistProviderOrder = async (payment, providerOrder) => {
  const updated = await prisma.payment.updateMany({
    where: { id: payment.id, status: 'CREATED', providerOrderId: null },
    data: { providerOrderId: providerOrder.id },
  })
  if (updated.count === 1) return { ...payment, providerOrderId: providerOrder.id }

  const existing = await prisma.payment.findUnique({ where: { id: payment.id } })
  if (existing?.providerOrderId === providerOrder.id) return existing
  throw paymentConflict('Payment attempt changed while saving its Razorpay Order')
}

export const createLegacyRazorpayOrder = async (req, res, next) => {
  const orderId = Number(req.body?.orderId)
  if (!Number.isSafeInteger(orderId) || orderId < 1) {
    res.status(400)
    return next(new Error('A valid orderId is required'))
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      await lockCustomerCheckout(tx, req)
      await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId} AND "userId" = ${req.user.id} AND "storeId" = ${req.store.id} FOR UPDATE`
      const order = await tx.order.findFirst({
        where: { id: orderId, userId: req.user.id, storeId: req.store.id },
        select: { id: true, status: true, totalPrice: true, currency: true, idempotencyKey: true },
      })
      if (!order) throw Object.assign(new Error('Order was not found'), { statusCode: 404 })

      const payments = await tx.payment.findMany({
        where: { orderId, userId: req.user.id, storeId: req.store.id },
        orderBy: { createdAt: 'asc' },
      })
      if (payments.length > 1 || payments.some((payment) => payment.provider !== 'RAZORPAY')) {
        throw paymentConflict('Order already has an incompatible payment')
      }

      let payment = payments[0]
      if (order.status !== 'AWAITING_PAYMENT' && !payment?.providerOrderId) {
        throw paymentConflict('Order is not awaiting payment')
      }
      if (payment) {
        const orderAmount = Math.round(Number(order.totalPrice) * 100)
        const paymentAmount = Math.round(Number(payment.amount) * 100)
        if (!Number.isSafeInteger(orderAmount) || orderAmount < 1
          || paymentAmount !== orderAmount || payment.currency !== order.currency) {
          throw paymentConflict('Payment amount does not match the saved Order')
        }
        if (payment.providerOrderId) return { order, payment, created: false }
        if (payment.status !== 'CREATED'
          && !(payment.status === 'FAILED' && !payment.providerPaymentId)) {
          throw paymentConflict('Payment cannot create a Razorpay Order in its current state')
        }
      } else {
        await assertNoUnresolvedCheckoutPayment(tx, req)
        const amountInPaise = Math.round(Number(order.totalPrice) * 100)
        if (!Number.isSafeInteger(amountInPaise) || amountInPaise < 1 || order.currency !== PAYMENT_CURRENCY) {
          throw paymentConflict('Saved Order amount is not payable')
        }
        payment = await tx.payment.create({
          data: {
            userId: req.user.id,
            storeId: req.store.id,
            orderId: order.id,
            provider: 'RAZORPAY',
            amount: order.totalPrice,
            currency: order.currency,
            status: 'CREATED',
            idempotencyKey: order.idempotencyKey || legacyOrderKey(order.id),
            paymentAttemptKey: null,
          },
        })
      }
      return { order, payment, created: payments.length === 0 }
    }, { isolationLevel: 'Serializable' })

    const payment = result.payment
    const receipt = receiptFor(payment.idempotencyKey || legacyOrderKey(result.order.id), req.user.id, req.store.id)
    if (payment.providerOrderId) {
      return res.status(200).json({ orderId: result.order.id, ...publicPaymentOrder(payment, receipt) })
    }

    let providerOrder
    if (!result.created || payment.status === 'FAILED') {
      try {
        providerOrder = await findRazorpayOrderByReceipt({
          receipt,
          amount: Math.round(Number(payment.amount) * 100),
          currency: payment.currency,
        })
      } catch (error) {
        if (['RAZORPAY_RECEIPT_MISMATCH', 'RAZORPAY_RECEIPT_AMBIGUOUS'].includes(error?.code)) {
          return next(paymentConflict(error.message))
        }
        return next(sanitizedProviderError(error))
      }
      if (!providerOrder) {
        return next(paymentConflict('Payment order creation is still in progress; retry with the same orderId'))
      }
      if (payment.status === 'FAILED') {
        const restored = await prisma.payment.updateMany({
          where: { id: payment.id, orderId: result.order.id, status: 'FAILED', providerOrderId: null },
          data: { status: 'CREATED' },
        })
        if (restored.count !== 1) return next(paymentConflict('Payment changed during Razorpay Order recovery'))
      }
    } else {
      try {
        providerOrder = await createProviderOrder({
          amountInPaise: Math.round(Number(payment.amount) * 100),
          currency: payment.currency,
          receipt,
        })
      } catch (providerError) {
        try {
          providerOrder = await findRazorpayOrderByReceipt({
            receipt,
            amount: Math.round(Number(payment.amount) * 100),
            currency: payment.currency,
          })
        } catch {
          await prisma.payment.updateMany({
            where: { id: payment.id, status: 'CREATED', providerOrderId: null },
            data: { status: 'FAILED' },
          })
          return next(sanitizedProviderError(providerError))
        }
        if (!providerOrder) {
          await prisma.payment.updateMany({
            where: { id: payment.id, status: 'CREATED', providerOrderId: null },
            data: { status: 'FAILED' },
          })
          return next(sanitizedProviderError(providerError))
        }
      }
    }

    if (!providerOrderMatches(providerOrder, {
      receipt,
      amountInPaise: Math.round(Number(payment.amount) * 100),
      currency: payment.currency,
    })) {
      return next(paymentConflict('Razorpay Order does not match the saved Order'))
    }
    const savedPayment = await persistProviderOrder(payment, providerOrder)
    return res.status(result.created ? 201 : 200).json({
      orderId: result.order.id,
      ...publicPaymentOrder(savedPayment, receipt),
    })
  } catch (error) {
    return next(error)
  }
}

export const createRazorpayOrder = async (req, res, next) => {
  const idempotencyKey = requestIdempotencyKey(req)
  const paymentAttemptKey = requestPaymentAttemptKey(req)
  if (!idempotencyKey || !/^[A-Za-z0-9_-]{1,128}$/.test(idempotencyKey)) {
    res.status(400)
    return next(new Error('A valid idempotencyKey is required'))
  }
  if (!paymentAttemptKey || !/^[A-Za-z0-9_-]{1,128}$/.test(paymentAttemptKey) || paymentAttemptKey === idempotencyKey) {
    res.status(400)
    return next(new Error('A distinct valid paymentAttemptKey is required'))
  }

  try {
    const shippingAddress = normalizeCheckoutAddress(req.body?.shippingAddress)
    const checkoutRequest = {
      ...req,
      body: {
        ...req.body,
        shippingAddress,
        billingAddress: req.body?.billingAddress || shippingAddress,
      },
    }
    const expectedCart = normalizeExpectedCart(req.body?.expectedCart)
    let attemptResult
    try {
      attemptResult = await prisma.$transaction(async (tx) => {
        await lockCustomerCheckout(tx, req)
        const existingAttempt = await tx.payment.findUnique({
          where: { userId_storeId_paymentAttemptKey: { userId: req.user.id, storeId: req.store.id, paymentAttemptKey } },
        })
        if (existingAttempt) {
          await assertPaymentCheckoutSnapshotMatchesRequest(tx, checkoutRequest, existingAttempt)
          assertExpectedCartMatches(expectedCart, existingAttempt.checkoutSnapshot?.items ?? [])
          await assertNoUnresolvedCheckoutPayment(tx, req, existingAttempt.id)
          if (isTerminalPaymentStatus(existingAttempt.status) && !isRecoverableProviderCreationFailure(existingAttempt)) {
            throw paymentConflict('This payment attempt is terminal; use a new paymentAttemptKey')
          }
          return { payment: existingAttempt, created: false }
        }

        const codPayment = await tx.payment.findFirst({
          where: { userId: req.user.id, storeId: req.store.id, idempotencyKey, provider: 'COD' },
          select: { id: true },
        })
        if (codPayment) throw paymentConflict('This checkout is already reserved for cash on delivery')

        const finalizedOrder = await tx.order.findUnique({
          where: { userId_storeId_idempotencyKey: { userId: req.user.id, storeId: req.store.id, idempotencyKey } },
          select: { id: true },
        })
        if (finalizedOrder) throw paymentConflict('This checkout already has a finalized Order')

        await assertNoUnresolvedCheckoutPayment(tx, req)

        const totals = await calculateTotals(tx, checkoutRequest, req.body?.couponCode)
        assertExpectedCartMatches(expectedCart, totals.cart?.items ?? [])
        const amountInPaise = Math.round(totals.total * 100)
        if (!Number.isSafeInteger(amountInPaise) || amountInPaise < 1) throw Object.assign(new Error('Cart total is not payable'), { statusCode: 400 })

        const checkoutSnapshot = createPaymentCheckoutSnapshot(totals, checkoutRequest, idempotencyKey)
        const payment = await tx.payment.create({
          data: {
            userId: req.user.id,
            storeId: req.store.id,
            provider: 'RAZORPAY',
            amount: totals.total,
            currency: PAYMENT_CURRENCY,
            status: 'CREATED',
            idempotencyKey,
            paymentAttemptKey,
            checkoutSnapshot,
          },
        })
        return { payment, created: true }
      }, { isolationLevel: 'Serializable' })
    } catch (error) {
      if (!['P2002', 'P2034'].includes(error?.code)) throw error
      const existingAttempt = await prisma.payment.findUnique({
        where: { userId_storeId_paymentAttemptKey: { userId: req.user.id, storeId: req.store.id, paymentAttemptKey } },
      })
      if (!existingAttempt) throw paymentConflict('Another payment attempt for this checkout is being created')
      await prisma.$transaction((tx) => assertPaymentCheckoutSnapshotMatchesRequest(tx, checkoutRequest, existingAttempt))
      if (existingAttempt.idempotencyKey !== idempotencyKey || (isTerminalPaymentStatus(existingAttempt.status) && !isRecoverableProviderCreationFailure(existingAttempt))) {
        throw paymentConflict('paymentAttemptKey is associated with an incompatible or terminal attempt')
      }
      attemptResult = { payment: existingAttempt, created: false }
    }

    let payment = attemptResult.payment
    if (payment.idempotencyKey !== idempotencyKey) return next(paymentConflict('paymentAttemptKey is associated with a different checkout'))
    const recoverableCreationFailure = isRecoverableProviderCreationFailure(payment)
    if (isTerminalPaymentStatus(payment.status) && !recoverableCreationFailure) return next(paymentConflict('This payment attempt is terminal; use a new paymentAttemptKey'))

    const amountInPaise = Math.round(Number(payment.amount) * 100)
    const snapshotAmountInPaise = Math.round(Number(payment.checkoutSnapshot?.total) * 100)
    if (!Number.isSafeInteger(amountInPaise) || amountInPaise < 1 || amountInPaise !== snapshotAmountInPaise || payment.checkoutSnapshot?.currency !== payment.currency) {
      return next(paymentConflict('Payment amount does not match its immutable checkout snapshot'))
    }

    const receipt = receiptFor(payment.paymentAttemptKey, req.user.id, req.store.id)
    if (payment.orderId || payment.providerOrderId) return res.status(200).json(publicPaymentOrder(payment, receipt))
    if (payment.status !== 'CREATED' && !recoverableCreationFailure) return next(paymentConflict(`Payment attempt is ${payment.status} and cannot create a Razorpay Order`))

    let providerOrder = null
    if (!attemptResult.created || recoverableCreationFailure) {
      try {
        providerOrder = await findRazorpayOrderByReceipt({ receipt, amount: amountInPaise, currency: payment.currency })
      } catch (error) {
        if (['RAZORPAY_RECEIPT_MISMATCH', 'RAZORPAY_RECEIPT_AMBIGUOUS'].includes(error?.code)) return next(paymentConflict(error.message))
        return next(sanitizedProviderError(error))
      }
      if (!providerOrder && recoverableCreationFailure) return next(paymentConflict('The failed payment attempt has no recoverable Razorpay Order; use a new paymentAttemptKey'))
      if (!providerOrder) return next(paymentConflict('Payment attempt creation is still in progress; retry with the same paymentAttemptKey'))
      if (recoverableCreationFailure) {
        const restored = await prisma.payment.updateMany({
          where: { id: payment.id, status: 'FAILED', providerOrderId: null, providerPaymentId: null, orderId: null },
          data: { providerOrderId: providerOrder.id, status: 'CREATED' },
        })
        if (restored.count !== 1) {
          const current = await prisma.payment.findUnique({ where: { id: payment.id } })
          if (current?.providerOrderId !== providerOrder.id) return next(paymentConflict('Payment attempt changed during receipt recovery'))
          payment = current
        } else {
          payment = { ...payment, providerOrderId: providerOrder.id, status: 'CREATED' }
        }
        return res.status(200).json(publicPaymentOrder(payment, receipt))
      }
    } else {
      try {
        providerOrder = await createProviderOrder({ amountInPaise, currency: payment.currency, receipt })
      } catch (providerError) {
        try {
          providerOrder = await findRazorpayOrderByReceipt({ receipt, amount: amountInPaise, currency: payment.currency })
        } catch (recoveryError) {
          if (['RAZORPAY_RECEIPT_MISMATCH', 'RAZORPAY_RECEIPT_AMBIGUOUS'].includes(recoveryError?.code)) return next(paymentConflict(recoveryError.message))
          await prisma.payment.updateMany({ where: { id: payment.id, status: 'CREATED', providerOrderId: null }, data: { status: 'FAILED' } }).catch(() => {})
          return next(sanitizedProviderError(providerError))
        }
        if (!providerOrder) {
          await prisma.payment.updateMany({ where: { id: payment.id, status: 'CREATED', providerOrderId: null }, data: { status: 'FAILED' } }).catch(() => {})
          return next(sanitizedProviderError(providerError))
        }
      }
    }

    if (!providerOrderMatches(providerOrder, { receipt, amountInPaise, currency: payment.currency })) {
      return next(paymentConflict('Razorpay Order does not match this Payment attempt'))
    }
    try {
      payment = await persistProviderOrder(payment, providerOrder)
    } catch (saveError) {
      try {
        const recoveredOrder = await findRazorpayOrderByReceipt({ receipt, amount: amountInPaise, currency: payment.currency })
        if (!recoveredOrder || recoveredOrder.id !== providerOrder.id) return next(sanitizedProviderError(saveError))
        payment = await persistProviderOrder(payment, recoveredOrder)
      } catch {
        return next(sanitizedProviderError(saveError))
      }
    }
    return res.status(attemptResult.created ? 201 : 200).json(publicPaymentOrder(payment, receipt))
  } catch (error) {
    return next(error?.statusCode ? error : sanitizedProviderError(error))
  }
}

const finalizeLinkedPayment = async (tx, currentPayment, req, razorpayPaymentId, razorpaySignature) => {
  if (!currentPayment.orderId) throw paymentConflict('Payment is not linked to an Order')
  if (currentPayment.providerPaymentId && currentPayment.providerPaymentId !== razorpayPaymentId) {
    throw paymentConflict('Payment verification conflict')
  }

  const completion = await finalizeAwaitingPaymentOrder(tx, {
    orderId: currentPayment.orderId,
    userId: req.user.id,
    storeId: req.store.id,
    payment: currentPayment,
  })

  let paymentStatus = currentPayment.status
  if (completion.finalized) {
    if (!['CREATED', 'AUTHORIZED', 'CAPTURED'].includes(currentPayment.status)) {
      throw paymentConflict('Payment cannot finalize an Order from its current status')
    }
    paymentStatus = currentPayment.status === 'CREATED' ? 'AUTHORIZED' : currentPayment.status
    const updated = await tx.payment.updateMany({
      where: {
        id: currentPayment.id,
        userId: req.user.id,
        storeId: req.store.id,
        provider: 'RAZORPAY',
        providerOrderId: currentPayment.providerOrderId,
        orderId: currentPayment.orderId,
        status: currentPayment.status,
        providerPaymentId: currentPayment.providerPaymentId,
      },
      data: {
        providerPaymentId: razorpayPaymentId,
        providerSignature: razorpaySignature,
        status: paymentStatus,
      },
    })
    if (updated.count !== 1) throw paymentConflict('Payment state changed while finalizing Order')
  }

  await queueShipment(tx, currentPayment.orderId)
  return { orderId: currentPayment.orderId, paymentStatus }
}

export const verifyRazorpayPayment = async (req, res) => {
  const localPaymentId = Number(req.body?.paymentId)
  const razorpayPaymentId = typeof req.body?.razorpay_payment_id === 'string' ? req.body.razorpay_payment_id.trim() : ''
  const razorpayOrderId = typeof req.body?.razorpay_order_id === 'string' ? req.body.razorpay_order_id.trim() : ''
  const razorpaySignature = typeof req.body?.razorpay_signature === 'string' ? req.body.razorpay_signature.trim() : ''

  if (!Number.isInteger(localPaymentId) || localPaymentId < 1 || !/^[A-Za-z0-9_-]{1,128}$/.test(razorpayPaymentId) || !/^order_[A-Za-z0-9_-]{1,128}$/.test(razorpayOrderId) || !/^[a-f0-9]{64}$/i.test(razorpaySignature)) {
    return res.status(400).json({ message: 'Invalid payment verification request' })
  }

  const payment = await prisma.payment.findFirst({ where: { id: localPaymentId, userId: req.user.id, storeId: req.store.id } })
  if (!payment || payment.provider !== 'RAZORPAY' || payment.providerOrderId !== razorpayOrderId) {
    return res.status(404).json({ message: 'Payment verification failed' })
  }
  if (!verifyRazorpaySignature({ orderId: razorpayOrderId, paymentId: razorpayPaymentId, signature: razorpaySignature })) {
    return res.status(400).json({ message: 'Payment verification failed' })
  }
  if (payment.providerPaymentId && payment.providerPaymentId !== razorpayPaymentId) {
    return res.status(409).json({ message: 'Payment verification conflict' })
  }
  if (payment.orderId) {
    try {
      const result = await prisma.$transaction(async (tx) => {
        await lockCustomerCheckout(tx, req)
        await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${localPaymentId} FOR UPDATE`
        const currentPayment = await tx.payment.findFirst({
          where: { id: localPaymentId, userId: req.user.id, storeId: req.store.id },
        })
        if (!currentPayment || currentPayment.provider !== 'RAZORPAY'
          || currentPayment.providerOrderId !== razorpayOrderId
          || currentPayment.orderId !== payment.orderId) {
          throw Object.assign(new Error('Payment verification failed'), { statusCode: 404 })
        }
        return finalizeLinkedPayment(tx, currentPayment, req, razorpayPaymentId, razorpaySignature)
      }, { isolationLevel: 'Serializable' })
      return res.status(200).json({ success: true, ...result })
    } catch (error) {
      if (isSerializationConflict(error)) {
        return res.status(409).json({ message: 'Order finalization is in progress; retry verification' })
      }
      return res.status(error?.statusCode || 500).json({ message: error?.statusCode ? error.message : 'Payment finalization failed' })
    }
  }
  if (payment.status === 'CREATED' && payment.providerOrderId && !payment.checkoutSnapshot) {
    return res.status(409).json({ message: 'This payment attempt predates immutable checkout snapshots and must be resolved before verification can continue' })
  }
  if (!payment.idempotencyKey || !payment.paymentAttemptKey || !payment.checkoutSnapshot) {
    return res.status(409).json({ message: 'Payment cannot be finalized' })
  }
  const storedAmountInPaise = Math.round(Number(payment.amount) * 100)
  const snapshotAmountInPaise = Math.round(Number(payment.checkoutSnapshot.total) * 100)
  if (!Number.isSafeInteger(storedAmountInPaise) || !Number.isSafeInteger(snapshotAmountInPaise)
    || storedAmountInPaise < 1 || storedAmountInPaise !== snapshotAmountInPaise
    || payment.checkoutSnapshot.currency !== payment.currency) {
    return res.status(409).json({ message: 'Payment amount does not match its immutable checkout snapshot' })
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      await lockCustomerCheckout(tx, req)
      await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${localPaymentId} FOR UPDATE`
      const currentPayment = await tx.payment.findFirst({ where: { id: localPaymentId, userId: req.user.id, storeId: req.store.id } })
      if (!currentPayment || currentPayment.provider !== 'RAZORPAY' || currentPayment.providerOrderId !== razorpayOrderId) throw Object.assign(new Error('Payment verification failed'), { statusCode: 404 })
      if (currentPayment.orderId) {
        return finalizeLinkedPayment(tx, currentPayment, req, razorpayPaymentId, razorpaySignature)
      }
      if (currentPayment.status !== 'CREATED' || (currentPayment.providerPaymentId && currentPayment.providerPaymentId !== razorpayPaymentId)) {
        throw Object.assign(new Error('Payment has already been finalized'), { statusCode: 409 })
      }
      if (!currentPayment.paymentAttemptKey || !currentPayment.checkoutSnapshot
        || currentPayment.paymentAttemptKey !== payment.paymentAttemptKey
        || Math.round(Number(currentPayment.amount) * 100) !== snapshotAmountInPaise
        || currentPayment.currency !== currentPayment.checkoutSnapshot.currency) {
        throw Object.assign(new Error('Payment attempt snapshot changed before verification'), { statusCode: 409 })
      }

      const claimed = await tx.payment.updateMany({
        where: { id: localPaymentId, userId: req.user.id, storeId: req.store.id, status: 'CREATED', providerPaymentId: null, orderId: null, paymentAttemptKey: currentPayment.paymentAttemptKey },
        data: { providerPaymentId: razorpayPaymentId, providerSignature: razorpaySignature, status: 'AUTHORIZED' },
      })
      if (claimed.count !== 1) {
        const finalizedPayment = await tx.payment.findUnique({ where: { id: localPaymentId } })
        if (finalizedPayment?.orderId) {
          await queueShipment(tx, finalizedPayment.orderId)
          return { orderId: finalizedPayment.orderId, paymentStatus: finalizedPayment.status }
        }
        throw Object.assign(new Error('Payment has already been finalized'), { statusCode: 409 })
      }

      const finalized = await finalizeOrderFromCart(tx, req, {
        idempotencyKey: currentPayment.idempotencyKey,
        requireIdempotency: true,
        checkoutSnapshot: currentPayment.checkoutSnapshot,
      })
      if (!finalized.created) return { checkoutConflict: true, paymentStatus: 'AUTHORIZED' }
      await tx.payment.update({ where: { id: localPaymentId }, data: { orderId: finalized.order.id } })
      await queueShipment(tx, finalized.order.id)
      return { orderId: finalized.order.id, paymentStatus: 'AUTHORIZED' }
    }, { isolationLevel: 'Serializable' })
    if (result.checkoutConflict) {
      return res.status(409).json({ message: 'Another payment attempt already finalized this checkout; payment requires reconciliation', paymentStatus: result.paymentStatus })
    }
    return res.status(200).json({ success: true, orderId: result.orderId, paymentStatus: result.paymentStatus })
  } catch (error) {
    if (isSerializationConflict(error)) {
      return res.status(409).json({ message: 'Order finalization is in progress; retry verification' })
    }
    if (error?.code === 'P2002') {
      try {
        const recorded = await prisma.payment.updateMany({
          where: {
            id: localPaymentId,
            userId: req.user.id,
            storeId: req.store.id,
            provider: 'RAZORPAY',
            providerOrderId: razorpayOrderId,
            paymentAttemptKey: payment.paymentAttemptKey,
            status: 'CREATED',
            providerPaymentId: null,
            orderId: null,
          },
          data: { providerPaymentId: razorpayPaymentId, providerSignature: razorpaySignature, status: 'AUTHORIZED' },
        })
        if (recorded.count === 1) {
          return res.status(409).json({ message: 'Checkout already finalized by another payment attempt; this Payment requires reconciliation', paymentStatus: 'AUTHORIZED' })
        }
        const currentPayment = await prisma.payment.findFirst({ where: { id: localPaymentId, userId: req.user.id, storeId: req.store.id } })
        if (currentPayment?.orderId) return res.status(200).json({ success: true, orderId: currentPayment.orderId, paymentStatus: currentPayment.status })
      } catch {
        return res.status(409).json({ message: 'Payment finalization conflict; Payment requires reconciliation' })
      }
      return res.status(409).json({ message: 'Payment finalization conflict; Payment requires reconciliation' })
    }
    return res.status(error?.statusCode || 500).json({ message: error?.statusCode ? error.message : 'Payment finalization failed' })
  }
}
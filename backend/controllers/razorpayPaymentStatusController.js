import prisma from '../lib/prisma.js'
import { fetchRazorpayOrderPayments } from '../services/razorpayService.js'

const PAYMENT_ATTEMPT_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const CHECKOUT_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const LATE_RAZORPAY_PAYMENT_AFTER_COD = 'LATE_RAZORPAY_PAYMENT_AFTER_COD'
const UNRESOLVED = Object.freeze({
  status: 'UNRESOLVED',
  checkoutWinner: null,
  orderId: null,
  retryDisposition: 'BLOCK',
})

const response = (status, checkoutWinner = null, orderId = null, retryDisposition = 'BLOCK') => ({
  status,
  checkoutWinner,
  orderId: status === 'UNRESOLVED' ? null : orderId,
  retryDisposition,
})

const validLinkedOrder = (payment, userId, storeId) => (
  Number.isSafeInteger(payment?.orderId)
  && payment.orderId > 0
  && payment.order?.id === payment.orderId
  && payment.order.userId === userId
  && payment.order.storeId === storeId
)

const providerPaymentsFor = async (payment) => {
  if (!payment.providerOrderId) return null
  const amountInPaise = Math.round(Number(payment.amount) * 100)
  if (!Number.isSafeInteger(amountInPaise) || amountInPaise < 1) return null
  try {
    const providerPayments = await fetchRazorpayOrderPayments({ orderId: payment.providerOrderId })
    if (!Array.isArray(providerPayments) || providerPayments.some((providerPayment) => (
      providerPayment.orderId !== payment.providerOrderId
      || providerPayment.amount !== amountInPaise
      || providerPayment.currency !== payment.currency
      || !['created', 'authorized', 'captured', 'refunded', 'failed', 'cancelled'].includes(providerPayment.status)
    ))) return null
    return providerPayments
  } catch {
    return null
  }
}

const providerPaymentsAreTerminal = async (payment) => {
  const providerPayments = await providerPaymentsFor(payment)
  return providerPayments !== null && providerPayments.every((providerPayment) => (
    ['failed', 'cancelled'].includes(providerPayment.status)
  ))
}

const noCheckoutRecords = async (userId, storeId, idempotencyKey) => {
  const [payment, order] = await Promise.all([
    prisma.payment.findFirst({
      where: { userId, storeId, idempotencyKey },
      select: { id: true },
    }),
    prisma.order.findFirst({
      where: { userId, storeId, idempotencyKey },
      select: { id: true },
    }),
  ])
  return !payment && !order
}

const validCodWinner = (payment, userId, storeId, idempotencyKey) => (
  payment?.provider === 'COD'
  && payment.userId === userId
  && payment.storeId === storeId
  && payment.idempotencyKey === idempotencyKey
  && ['PENDING_COLLECTION', 'COD_COLLECTED'].includes(payment.status)
  && validLinkedOrder(payment, userId, storeId)
)

const lateRazorpayPaymentExists = (paymentId) => prisma.paymentWebhookEvent.findFirst({
  where: {
    paymentId,
    provider: 'RAZORPAY',
    status: 'REJECTED',
    rejectionReason: LATE_RAZORPAY_PAYMENT_AFTER_COD,
  },
  select: { id: true },
})

export const getRazorpayPaymentStatus = async (req, res, next) => {
  const { idempotencyKey, paymentAttemptKey } = req.body ?? {}
  if (typeof idempotencyKey !== 'string'
    || !CHECKOUT_KEY_PATTERN.test(idempotencyKey)
    || (paymentAttemptKey !== undefined
      && (typeof paymentAttemptKey !== 'string'
        || !PAYMENT_ATTEMPT_KEY_PATTERN.test(paymentAttemptKey)
        || idempotencyKey === paymentAttemptKey))) {
    return res.json(UNRESOLVED)
  }

  try {
    const [razorpayPayments, codPayments] = await Promise.all([
      prisma.payment.findMany({
        where: {
          userId: req.user.id,
          storeId: req.store.id,
          provider: 'RAZORPAY',
          idempotencyKey,
        },
        include: {
          order: { select: { id: true, userId: true, storeId: true } },
        },
      }),
      prisma.payment.findMany({
        where: {
          userId: req.user.id,
          storeId: req.store.id,
          provider: 'COD',
          idempotencyKey,
        },
        include: {
          order: { select: { id: true, userId: true, storeId: true } },
        },
      }),
    ])
    const payment = paymentAttemptKey === undefined
      ? razorpayPayments[0] ?? null
      : razorpayPayments.find((candidate) => candidate.paymentAttemptKey === paymentAttemptKey) ?? null
    if (codPayments.length > 1) return res.json(UNRESOLVED)
    const codPayment = codPayments[0] ?? null

    if (codPayment) {
      if (!validCodWinner(codPayment, req.user.id, req.store.id, idempotencyKey)) {
        return res.json(UNRESOLVED)
      }
      for (const razorpayPayment of razorpayPayments) {
        const latePayment = await lateRazorpayPaymentExists(razorpayPayment.id)
        if (latePayment
          || ['AUTHORIZED', 'CAPTURED', 'REFUNDED'].includes(razorpayPayment.status)
          || razorpayPayment.providerPaymentId) {
          return res.json(response('MANUAL_REVIEW', 'COD', codPayment.orderId))
        }
        if (['CREATED', 'FAILED', 'CANCELLED'].includes(razorpayPayment.status)) {
          const providerPayments = await providerPaymentsFor(razorpayPayment)
          if (providerPayments === null
            || providerPayments.some((providerPayment) => providerPayment.status === 'created')) {
            return res.json(UNRESOLVED)
          }
          if (providerPayments.some((providerPayment) => ['authorized', 'captured', 'refunded'].includes(providerPayment.status))) {
            return res.json(response('MANUAL_REVIEW', 'COD', codPayment.orderId))
          }
          if (!providerPayments.every((providerPayment) => ['failed', 'cancelled'].includes(providerPayment.status))) {
            return res.json(UNRESOLVED)
          }
        } else {
          return res.json(UNRESOLVED)
        }
      }
      return res.json(response('COD_WON', 'COD', codPayment.orderId))
    }

    if (paymentAttemptKey === undefined && payment) return res.json(UNRESOLVED)

    if (!payment) {
      const conflictingPayment = await prisma.payment.findFirst({
        where: { userId: req.user.id, storeId: req.store.id, idempotencyKey },
        select: { id: true },
      })
      if (conflictingPayment) return res.json(UNRESOLVED)
      return res.json(await noCheckoutRecords(req.user.id, req.store.id, idempotencyKey)
        ? response('NO_ATTEMPT', null, null, 'NEW_ATTEMPT')
        : UNRESOLVED)
    }

    if (payment.status === 'AUTHORIZED' || payment.status === 'CAPTURED') {
      return res.json(validLinkedOrder(payment, req.user.id, req.store.id)
        && payment.providerPaymentId
        ? response(payment.status, 'RAZORPAY', payment.orderId)
        : UNRESOLVED)
    }
    if (payment.status === 'REFUNDED') {
      if (payment.orderId !== null && !validLinkedOrder(payment, req.user.id, req.store.id)) {
        return res.json(UNRESOLVED)
      }
      return res.json(response(
        'REFUNDED',
        payment.orderId ? 'RAZORPAY' : null,
        payment.orderId,
        payment.orderId ? 'BLOCK' : 'NEW_ATTEMPT',
      ))
    }
    if (payment.status === 'FAILED' || payment.status === 'CANCELLED') {
      const providerPayments = await providerPaymentsFor(payment)
      if (!providerPayments?.length
        || !providerPayments.every((providerPayment) => ['failed', 'cancelled'].includes(providerPayment.status))) {
        return res.json(UNRESOLVED)
      }
      return res.json(response(payment.status, null, null, 'NEW_ATTEMPT'))
    }
    if (payment.status === 'CREATED' && !payment.orderId && payment.providerOrderId) {
      if (!await providerPaymentsAreTerminal(payment)) return res.json(UNRESOLVED)
      return res.json(response('CREATED', null, null, 'SAME_ATTEMPT'))
    }
    return res.json(UNRESOLVED)
  } catch (error) {
    if (typeof error?.code === 'string' && error.code.startsWith('RAZORPAY_')) {
      return res.json(UNRESOLVED)
    }
    return next(error)
  }
}

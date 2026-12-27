import crypto from 'node:crypto'
import prisma from '../lib/prisma.js'
import { finalizeOrderFromCart, lockCustomerCheckout } from './customerCommerceController.js'
import { verifyRazorpayWebhookSignature } from '../services/razorpayService.js'
import { queueShipment } from '../services/shipmentQueue.js'

export const SUPPORTED_WEBHOOK_EVENTS = new Set([
  'payment.authorized',
  'payment.captured',
  'payment.failed',
  'order.paid',
  'refund.created',
  'refund.processed',
  'refund.failed',
  'refund.speed_changed',
])

export const WEBHOOK_PROCESSING_LEASE_MS = 60 * 1000

const INVALID_WEBHOOK_MESSAGE = 'Invalid webhook request'
const PROVIDER_REFERENCE_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const INVALID_CAPTURE_CODE = 'INVALID_RAZORPAY_CAPTURE'
const INVALID_REFUND_CODE = 'INVALID_RAZORPAY_REFUND'
const LATE_RAZORPAY_PAYMENT_AFTER_COD = 'LATE_RAZORPAY_PAYMENT_AFTER_COD'
const REFUND_PRECEDED_AUTHORIZATION = 'REFUND_PRECEDED_AUTHORIZATION'
const MAX_REFUND_AMOUNT_PAISE = 2_147_483_647
const REFUND_RECONCILIATION_MESSAGE = 'Payment refund requires manual fulfillment review.'
const INVALID_ORDER_PAID_EVIDENCE = 'INVALID_ORDER_PAID_EVIDENCE'

class InvalidCaptureError extends Error {
  constructor() {
    super('Captured payment does not match the local Payment')
    this.code = INVALID_CAPTURE_CODE
  }
}

class InvalidRefundError extends Error {
  constructor() {
    super('Refund does not match the local Payment')
    this.code = INVALID_REFUND_CODE
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const validReference = (value) => typeof value === 'string' && PROVIDER_REFERENCE_PATTERN.test(value.trim())

const paiseFromPaymentAmount = (value) => {
  const amount = Number(value)
  const scaled = amount * 100
  const paise = Math.round(scaled)
  if (!Number.isFinite(amount) || !Number.isSafeInteger(paise)
    || Math.abs(scaled - paise) > 1e-7) return null
  return paise
}

export const extractWebhookDetails = (payload) => {
  if (!isRecord(payload) || typeof payload.event !== 'string' || !SUPPORTED_WEBHOOK_EVENTS.has(payload.event.trim())) return null

  const eventType = payload.event.trim()
  const isRefundEvent = eventType.startsWith('refund.')
  const entity = isRefundEvent
    ? payload?.payload?.refund?.entity
    : eventType === 'order.paid'
      ? payload?.payload?.order?.entity
      : (isRecord(payload?.payload?.payment?.entity)
        ? payload.payload.payment.entity
        : payload?.payload?.order?.entity)
  if (!entity) return null

  if (!isRecord(entity)) return null
  if (isRefundEvent) {
    const refund = entity
    const payment = payload?.payload?.payment?.entity
    if (!isRecord(payment)
      || !validReference(refund.id)
      || !validReference(refund.payment_id)
      || !validReference(payment.id)
      || typeof payment.captured !== 'boolean'
      || refund.payment_id.trim() !== payment.id.trim()
      || !Number.isSafeInteger(refund.amount)
      || refund.amount < 1
      || !/^[A-Z]{3}$/.test(refund.currency || '')
      || !Number.isSafeInteger(payment.amount)
      || payment.amount < 1
      || payment.currency !== refund.currency
      || (payment.order_id != null && !validReference(payment.order_id))) return null

    let refundStatus
    if (eventType === 'refund.created') refundStatus = 'PENDING'
    else if (eventType === 'refund.processed') refundStatus = 'PROCESSED'
    else if (eventType === 'refund.failed') refundStatus = 'FAILED'
    else if (['pending', 'processed', 'failed'].includes(refund.status)) {
      refundStatus = refund.status.toUpperCase()
    } else {
      return null
    }

    return {
      eventType,
      providerPaymentId: payment.id.trim(),
      providerOrderId: validReference(payment.order_id) ? payment.order_id.trim() : null,
      refundId: refund.id.trim(),
      refundPaymentId: refund.payment_id.trim(),
      refundAmountPaise: refund.amount,
      refundCurrency: refund.currency,
      originalPaymentAmountPaise: payment.amount,
      providerPaymentCaptured: payment.captured,
      refundStatus,
    }
  }

  const isOrderEvent = eventType === 'order.paid'
  const nestedPayment = isRecord(payload?.payload?.payment?.entity)
    ? payload.payload.payment.entity
    : null
  const providerOrderId = isOrderEvent ? entity.id : entity.order_id
  const providerPaymentId = isOrderEvent
    ? (nestedPayment && validReference(nestedPayment.id)
      ? nestedPayment.id.trim()
      : null)
    : entity.id
  const orderAmount = isOrderEvent ? entity.amount : null
  const orderAmountPaid = isOrderEvent ? entity.amount_paid : null
  const orderAmountDue = isOrderEvent ? entity.amount_due : null
  const orderCurrency = isOrderEvent ? entity.currency : null
  const orderStatus = isOrderEvent ? entity.status : null
  const orderPaymentOrderId = isOrderEvent && typeof nestedPayment?.order_id === 'string'
    ? nestedPayment.order_id.trim()
    : null
  const orderPaymentStatus = isOrderEvent ? nestedPayment?.status : null
  const orderPaymentCaptured = isOrderEvent ? nestedPayment?.captured : null
  const orderPaymentAmount = isOrderEvent ? nestedPayment?.amount : null
  const orderPaymentCurrency = isOrderEvent ? nestedPayment?.currency : null
  if (!validReference(providerOrderId) && !validReference(providerPaymentId)) return null
  if (isOrderEvent) {
    if (!validReference(providerOrderId)
      || !nestedPayment
      || !validReference(nestedPayment.id)) return null
  }
  const isCapturedEvent = eventType === 'payment.captured'
  const isAuthorizedEvent = eventType === 'payment.authorized'
  const includesPaymentAmount = isCapturedEvent || isAuthorizedEvent || eventType === 'payment.failed'
  if (includesPaymentAmount && (!validReference(providerOrderId)
    || !validReference(providerPaymentId)
    || !Number.isSafeInteger(entity.amount)
    || entity.amount < 1
    || typeof entity.currency !== 'string'
    || !/^[A-Z]{3}$/.test(entity.currency))) return null

  return {
    eventType,
    providerOrderId: validReference(providerOrderId) ? providerOrderId.trim() : null,
    providerPaymentId: validReference(providerPaymentId) ? providerPaymentId.trim() : null,
    amount: includesPaymentAmount ? entity.amount : null,
    currency: includesPaymentAmount ? entity.currency : null,
    orderAmount,
    orderAmountPaid,
    orderAmountDue,
    orderCurrency,
    orderStatus,
    orderPaymentOrderId,
    orderPaymentStatus,
    orderPaymentCaptured,
    orderPaymentAmount,
    orderPaymentCurrency,
  }
}

const extractInvalidOrderPaidDetails = (payload) => {
  const orderEntity = payload?.payload?.order?.entity
  const paymentEntity = payload?.payload?.payment?.entity
  const providerOrderId = validReference(orderEntity?.id) ? orderEntity.id.trim() : null
  const providerPaymentId = validReference(paymentEntity?.id) ? paymentEntity.id.trim() : null
  let validationFailureReason = INVALID_ORDER_PAID_EVIDENCE

  if (!isRecord(orderEntity)) validationFailureReason = 'MISSING_ORDER_ENTITY'
  else if (!providerOrderId) validationFailureReason = 'INVALID_ORDER_ID'
  else if (!isRecord(paymentEntity)) validationFailureReason = 'MISSING_PAYMENT_ENTITY'
  else if (!providerPaymentId) validationFailureReason = 'MISSING_PAYMENT_ID'

  return { providerOrderId, providerPaymentId, validationFailureReason }
}

const resolvePayment = async (db, { providerOrderId, providerPaymentId }) => {
  if (providerOrderId) {
    const paymentByOrder = await db.payment.findFirst({ where: { provider: 'RAZORPAY', providerOrderId } })
    if (paymentByOrder) return paymentByOrder
  }

  if (providerPaymentId) {
    return db.payment.findFirst({ where: { provider: 'RAZORPAY', providerPaymentId } })
  }

  return null
}

const activeRefundsForPayment = async (db, paymentId) => db.paymentRefund.findMany({
  where: { paymentId, status: { in: ['PENDING', 'PROCESSED'] } },
  select: { id: true },
})

const lockShipmentForOrder = async (tx, orderId) => {
  await tx.$queryRaw`SELECT "id" FROM "Shipment" WHERE "orderId" = ${orderId} FOR UPDATE`
}

const updateShipmentForRefund = async (tx, payment, hasActiveRefund, now) => {
  if (!payment.orderId) return

  if (hasActiveRefund) {
    await lockShipmentForOrder(tx, payment.orderId)
    await tx.shipment.updateMany({
      where: {
        orderId: payment.orderId,
        status: { in: ['PENDING', 'RETRY_SCHEDULED', 'PROCESSING', 'CREATED'] },
        submissionState: { not: 'IN_FLIGHT' },
      },
      data: {
        status: 'RECONCILIATION_REQUIRED',
        lastError: REFUND_RECONCILIATION_MESSAGE,
        processingStartedAt: null,
        processingLeaseToken: null,
      },
    })
    await tx.shipment.updateMany({
      where: {
        orderId: payment.orderId,
        status: 'SUBMISSION_AUTHORIZED',
        submissionState: 'IN_FLIGHT',
      },
      data: {
        status: 'RECONCILIATION_REQUIRED',
        lastError: REFUND_RECONCILIATION_MESSAGE,
      },
    })
    return
  }

  await lockShipmentForOrder(tx, payment.orderId)
  await tx.shipment.updateMany({
    where: {
      orderId: payment.orderId,
      status: 'RECONCILIATION_REQUIRED',
      lastError: REFUND_RECONCILIATION_MESSAGE,
      shiprocketOrderId: null,
      shiprocketShipmentId: null,
      submissionState: { in: ['NOT_SUBMITTED', 'CONFIRMED_ABSENT'] },
      processingStartedAt: null,
      processingLeaseToken: null,
    },
    data: {
      status: 'PENDING',
      lastError: null,
      nextAttemptAt: now,
      processingStartedAt: null,
      processingLeaseToken: null,
    },
  })
}

const createOrFindEvent = async (db, { providerEventId, eventType, paymentId, now }) => {
  try {
    return await db.paymentWebhookEvent.create({
      data: {
        provider: 'RAZORPAY',
        providerEventId,
        eventType,
        paymentId,
        status: 'RECEIVED',
        receivedAt: now,
      },
    })
  } catch (error) {
    if (error?.code !== 'P2002') throw error
    return db.paymentWebhookEvent.findUnique({
      where: { provider_providerEventId: { provider: 'RAZORPAY', providerEventId } },
    })
  }
}

const rejectClaimedWebhookEvent = async (db, {
  providerEventId,
  processingLeaseToken,
  reason,
  reconciliationDetails,
}) => {
  const rejected = await db.paymentWebhookEvent.updateMany({
    where: { provider: 'RAZORPAY', providerEventId, status: 'PROCESSING', processingLeaseToken },
    data: {
      status: 'REJECTED',
      rejectionReason: reason,
      ...(reconciliationDetails ? { reconciliationDetails } : {}),
      processingLeaseToken: null,
      processingStartedAt: null,
      processedAt: null,
      failedAt: null,
      lastError: null,
    },
  })
  if (rejected.count !== 1) {
    throw new Error('Webhook terminal rejection could not be recorded by the active processing lease')
  }
  return { processed: false, rejected: true, rejectionReason: reason }
}

const recordLateRazorpayPayment = async (tx, currentPayment, providerPaymentId, eventType) => {
  const paymentWithProviderId = await tx.payment.findFirst({
    where: { provider: 'RAZORPAY', providerPaymentId },
  })
  if (paymentWithProviderId && paymentWithProviderId.id !== currentPayment.id) {
    throw new InvalidCaptureError()
  }

  const status = currentPayment.status === 'REFUNDED'
    ? 'REFUNDED'
    : eventType === 'payment.captured' || currentPayment.status === 'CAPTURED'
      ? 'CAPTURED'
      : 'AUTHORIZED'
  const recorded = await tx.payment.updateMany({
    where: {
      id: currentPayment.id,
      provider: 'RAZORPAY',
      providerOrderId: currentPayment.providerOrderId,
      providerPaymentId: currentPayment.providerPaymentId,
    },
    data: { providerPaymentId, status },
  })
  if (recorded.count !== 1) throw new InvalidCaptureError()
}

const lateRazorpayReconciliationDetails = ({ providerOrderId, providerPaymentId, amount, currency }) => ({
  providerOrderId,
  providerPaymentId,
  amountPaise: amount,
  currency,
})

const orderPaidInvestigationDetails = ({ providerOrderId, providerPaymentId, validationFailureReason }) => ({
  providerOrderId: validReference(providerOrderId) ? providerOrderId.trim() : null,
  providerPaymentId: validReference(providerPaymentId) ? providerPaymentId.trim() : null,
  validationFailureReason,
})

export const createWebhookProcessor = ({
  prismaClient = prisma,
  clock = () => new Date(),
  afterClaimed = async () => {},
  finalizeOrder = finalizeOrderFromCart,
  enqueueShipment = queueShipment,
  lockCheckout = lockCustomerCheckout,
} = {}) => ({
  async receive({
    providerEventId,
    eventType,
    providerOrderId = null,
    providerPaymentId = null,
    amount = null,
    currency = null,
    refundId = null,
    refundPaymentId = null,
    refundAmountPaise = null,
    refundCurrency = null,
    originalPaymentAmountPaise = null,
    providerPaymentCaptured = true,
    refundStatus = null,
    orderAmount = null,
    orderAmountPaid = null,
    orderAmountDue = null,
    orderCurrency = null,
    orderStatus = null,
    orderPaymentOrderId = null,
    orderPaymentStatus = null,
    orderPaymentCaptured = null,
    orderPaymentAmount = null,
    orderPaymentCurrency = null,
    validationFailureReason = null,
  }) {
    const now = clock()
    const payment = validationFailureReason
      ? null
      : await resolvePayment(prismaClient, { providerOrderId, providerPaymentId })
    const event = await createOrFindEvent(prismaClient, {
      providerEventId,
      eventType,
      paymentId: payment?.id || null,
      now,
    })
    if (!event) throw new Error('Webhook event could not be loaded')

    const staleBefore = new Date(now.getTime() - WEBHOOK_PROCESSING_LEASE_MS)
    const processingLeaseToken = crypto.randomUUID()
    const claimed = await prismaClient.paymentWebhookEvent.updateMany({
      where: {
        provider: 'RAZORPAY',
        providerEventId,
        OR: [
          { status: 'RECEIVED' },
          { status: 'FAILED' },
          { status: 'PROCESSING', processingStartedAt: { lt: staleBefore } },
        ],
      },
      data: {
        status: 'PROCESSING',
        rejectionReason: null,
        processingLeaseToken,
        processingStartedAt: now,
        failedAt: null,
        lastError: null,
      },
    })

    if (claimed.count !== 1) return { processed: false }

    await afterClaimed({ providerEventId })

    try {
      if (validationFailureReason) {
        const recorded = await prismaClient.paymentWebhookEvent.updateMany({
          where: { provider: 'RAZORPAY', providerEventId, status: 'PROCESSING', processingLeaseToken },
          data: {
            status: 'FAILED',
            rejectionReason: null,
            reconciliationDetails: orderPaidInvestigationDetails({
              providerOrderId,
              providerPaymentId,
              validationFailureReason,
            }),
            processingLeaseToken: null,
            processingStartedAt: null,
            processedAt: null,
            failedAt: clock(),
            lastError: validationFailureReason,
          },
        })
        if (recorded.count !== 1) {
          throw new Error('Invalid webhook evidence could not be recorded by the active processing lease')
        }
        return { processed: false, validationFailureReason }
      }

      if (eventType.startsWith('refund.')) {
        if (!payment) throw new InvalidRefundError()
        await prismaClient.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${payment.id} FOR UPDATE`
          const currentPayment = await tx.payment.findFirst({
            where: { id: payment.id, provider: 'RAZORPAY' },
          })
          const paymentAmountPaise = paiseFromPaymentAmount(currentPayment?.amount)
          if (!currentPayment
            || currentPayment.providerPaymentId && currentPayment.providerPaymentId !== providerPaymentId
            || currentPayment.providerOrderId !== providerOrderId && providerOrderId !== null
            || refundPaymentId !== providerPaymentId
            || (!providerOrderId && currentPayment.providerPaymentId !== providerPaymentId)
            || !Number.isSafeInteger(refundAmountPaise)
            || refundAmountPaise < 1
            || refundAmountPaise > MAX_REFUND_AMOUNT_PAISE
            || refundCurrency !== currentPayment.currency
            || originalPaymentAmountPaise !== paymentAmountPaise
            || !paymentAmountPaise
            || refundAmountPaise > paymentAmountPaise
            || typeof providerPaymentCaptured !== 'boolean'
            || !['PENDING', 'PROCESSED', 'FAILED'].includes(refundStatus)) {
            throw new InvalidRefundError()
          }

          if (providerPaymentCaptured) {
            if (!['AUTHORIZED', 'CAPTURED', 'REFUNDED'].includes(currentPayment.status)) {
              throw new InvalidRefundError()
            }
          } else {
            if (!['CREATED', 'AUTHORIZED', 'CANCELLED', 'REFUNDED'].includes(currentPayment.status)
              || currentPayment.status === 'CAPTURED') {
              throw new InvalidRefundError()
            }
          }

          const existingRefund = await tx.paymentRefund.findUnique({
            where: { razorpayRefundId: refundId },
          })
          if (existingRefund && (existingRefund.paymentId !== currentPayment.id
            || existingRefund.amountPaise !== refundAmountPaise
            || existingRefund.currency !== refundCurrency)) {
            throw new InvalidRefundError()
          }

          let nextStatus = refundStatus
          if (existingRefund?.status === 'PROCESSED'
            || (existingRefund?.status === 'FAILED' && refundStatus === 'PENDING')) {
            nextStatus = existingRefund.status
          }
          const processedAt = nextStatus === 'PROCESSED'
            ? existingRefund?.processedAt || clock()
            : null
          if (existingRefund) {
            await tx.paymentRefund.update({
              where: { id: existingRefund.id },
              data: { status: nextStatus, processedAt },
            })
          } else {
            await tx.paymentRefund.create({
              data: {
                paymentId: currentPayment.id,
                razorpayRefundId: refundId,
                amountPaise: refundAmountPaise,
                currency: refundCurrency,
                status: nextStatus,
                processedAt,
              },
            })
          }

          const refunds = await tx.paymentRefund.findMany({
            where: { paymentId: currentPayment.id, status: 'PROCESSED' },
            select: { amountPaise: true },
          })
          const processedTotalPaise = refunds.reduce((total, row) => total + row.amountPaise, 0)
          if (!Number.isSafeInteger(processedTotalPaise) || processedTotalPaise > paymentAmountPaise) {
            throw new InvalidRefundError()
          }
          if (processedTotalPaise === paymentAmountPaise && currentPayment.status !== 'REFUNDED') {
            if (providerPaymentCaptured
              ? ['AUTHORIZED', 'CAPTURED', 'REFUNDED'].includes(currentPayment.status)
              : ['CREATED', 'AUTHORIZED', 'CANCELLED', 'REFUNDED'].includes(currentPayment.status)) {
              await tx.payment.update({
                where: { id: currentPayment.id },
                data: { status: 'REFUNDED' },
              })
            }
          }

          const activeRefunds = await activeRefundsForPayment(tx, currentPayment.id)
          await updateShipmentForRefund(tx, currentPayment, activeRefunds.length > 0, clock())
        }, { isolationLevel: 'Serializable' })
      } else if (eventType === 'payment.authorized') {
        if (!payment) throw new InvalidCaptureError()
        const terminalRejectionReason = await prismaClient.$transaction(async (tx) => {
            const checkoutRequest = {
              user: { id: payment.userId },
              store: { id: payment.storeId },
              body: { idempotencyKey: payment.idempotencyKey },
            }
            await lockCheckout(tx, checkoutRequest)
            await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${payment.id} FOR UPDATE`
            const currentPayment = await tx.payment.findFirst({
              where: { id: payment.id, provider: 'RAZORPAY' },
            })
            if (!currentPayment
              || currentPayment.providerOrderId !== providerOrderId
              || (currentPayment.providerPaymentId && currentPayment.providerPaymentId !== providerPaymentId)
              || (amount !== null && (!Number.isSafeInteger(amount)
                || amount !== paiseFromPaymentAmount(currentPayment.amount)
                || currency !== currentPayment.currency
                || (currentPayment.checkoutSnapshot
                  && amount !== Math.round(Number(currentPayment.checkoutSnapshot.total) * 100))))) {
              throw new InvalidCaptureError()
            }
            if (!currentPayment.idempotencyKey) return null
            if (providerPaymentId) {
              const paymentByProviderPaymentId = await tx.payment.findFirst({
                where: { provider: 'RAZORPAY', providerPaymentId },
              })
              if (paymentByProviderPaymentId && paymentByProviderPaymentId.id !== currentPayment.id) {
                throw new InvalidCaptureError()
              }
            }
            if (currentPayment.status === 'REFUNDED') {
              await recordLateRazorpayPayment(tx, currentPayment, providerPaymentId, eventType)
              return REFUND_PRECEDED_AUTHORIZATION
            }
            const codPayment = await tx.payment.findFirst({
              where: {
                userId: currentPayment.userId,
                storeId: currentPayment.storeId,
                idempotencyKey: currentPayment.idempotencyKey,
                provider: 'COD',
                status: { in: ['PENDING_COLLECTION', 'COD_COLLECTED'] },
              },
            })
            if (!codPayment) return null
            if (providerPaymentId) {
              await recordLateRazorpayPayment(tx, currentPayment, providerPaymentId, eventType)
            }
            return LATE_RAZORPAY_PAYMENT_AFTER_COD
          }, { isolationLevel: 'Serializable' })
        if (terminalRejectionReason) {
          const rejection = await rejectClaimedWebhookEvent(prismaClient, {
            providerEventId,
            processingLeaseToken,
            reason: terminalRejectionReason,
            reconciliationDetails: lateRazorpayReconciliationDetails({
              providerOrderId,
              providerPaymentId,
              amount,
              currency,
            }),
          })
          return rejection
        }
        if (!providerPaymentId) throw new InvalidCaptureError()
        await prismaClient.$transaction(async (tx) => {
          await lockCheckout(tx, {
            user: { id: payment.userId },
            store: { id: payment.storeId },
            body: { idempotencyKey: payment.idempotencyKey },
          })
          await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${payment.id} FOR UPDATE`
          const currentPayment = await tx.payment.findFirst({
            where: { id: payment.id, provider: 'RAZORPAY' },
          })
          if (!currentPayment
            || currentPayment.providerOrderId !== providerOrderId
            || (currentPayment.providerPaymentId && currentPayment.providerPaymentId !== providerPaymentId)
            || ['FAILED', 'CANCELLED', 'REFUNDED', 'CAPTURED'].includes(currentPayment.status)) {
            if (currentPayment?.status === 'CAPTURED'
              && currentPayment.providerPaymentId === providerPaymentId) return
            throw new InvalidCaptureError()
          }
          await tx.payment.updateMany({
            where: {
              id: currentPayment.id,
              provider: 'RAZORPAY',
              providerOrderId,
              status: { in: ['CREATED', 'AUTHORIZED'] },
            },
            data: { providerPaymentId, status: 'AUTHORIZED' },
          })
        }, { isolationLevel: 'Serializable' })
      } else if (eventType === 'payment.failed') {
        if (!payment) throw new InvalidCaptureError()
        await prismaClient.$transaction(async (tx) => {
          await lockCheckout(tx, {
            user: { id: payment.userId },
            store: { id: payment.storeId },
            body: { idempotencyKey: payment.idempotencyKey },
          })
          await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${payment.id} FOR UPDATE`
          const currentPayment = await tx.payment.findFirst({
            where: { id: payment.id, provider: 'RAZORPAY' },
          })
          if (!currentPayment
            || currentPayment.providerOrderId !== providerOrderId
            || (providerPaymentId && currentPayment.providerPaymentId && currentPayment.providerPaymentId !== providerPaymentId)
            || (amount !== null && (!Number.isSafeInteger(amount)
              || amount !== paiseFromPaymentAmount(currentPayment.amount)
              || currency !== currentPayment.currency))) {
            throw new InvalidCaptureError()
          }
          if (['AUTHORIZED', 'CAPTURED', 'REFUNDED'].includes(currentPayment.status)) return
          if (['FAILED', 'CANCELLED'].includes(currentPayment.status)) {
            if (providerPaymentId) {
              await tx.payment.updateMany({
                where: { id: currentPayment.id, provider: 'RAZORPAY', providerOrderId },
                data: { providerPaymentId },
              })
            }
            return
          }
          await tx.payment.updateMany({
            where: {
              id: currentPayment.id,
              provider: 'RAZORPAY',
              providerOrderId,
              status: { in: ['CREATED'] },
            },
            data: {
              ...(providerPaymentId ? { providerPaymentId } : {}),
              status: 'FAILED',
            },
          })
        }, { isolationLevel: 'Serializable' })
      } else if (eventType === 'order.paid') {
        if (!payment) throw new InvalidCaptureError()
        const terminalRejectionReason = await prismaClient.$transaction(async (tx) => {
          await lockCheckout(tx, {
            user: { id: payment.userId },
            store: { id: payment.storeId },
            body: { idempotencyKey: payment.idempotencyKey },
          })
          await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${payment.id} FOR UPDATE`
          const currentPayment = await tx.payment.findFirst({
            where: { id: payment.id, provider: 'RAZORPAY' },
          })
          const expectedAmountPaise = paiseFromPaymentAmount(currentPayment?.amount)
          if (!currentPayment
            || currentPayment.providerOrderId !== providerOrderId
            || !currentPayment.idempotencyKey
            || !currentPayment.checkoutSnapshot
            || !Number.isSafeInteger(expectedAmountPaise)
            || expectedAmountPaise !== Math.round(Number(currentPayment.checkoutSnapshot.total) * 100)
            || currentPayment.checkoutSnapshot.currency !== currentPayment.currency
            || orderStatus !== 'paid'
            || !Number.isSafeInteger(orderAmount)
            || orderAmount !== expectedAmountPaise
            || !Number.isSafeInteger(orderAmountPaid)
            || orderAmountPaid !== orderAmount
            || !Number.isSafeInteger(orderAmountDue)
            || orderAmountDue !== 0
            || orderCurrency !== currentPayment.currency
            || !validReference(providerPaymentId)
            || orderPaymentOrderId !== providerOrderId
            || orderPaymentStatus !== 'captured'
            || orderPaymentCaptured !== true
            || !Number.isSafeInteger(orderPaymentAmount)
            || orderPaymentAmount !== expectedAmountPaise
            || orderPaymentCurrency !== currentPayment.currency
            || (currentPayment.providerPaymentId && currentPayment.providerPaymentId !== providerPaymentId)) {
            throw new InvalidCaptureError()
          }
          if (providerPaymentId) {
            const paymentByProviderPaymentId = await tx.payment.findFirst({
              where: { provider: 'RAZORPAY', providerPaymentId },
            })
            if (paymentByProviderPaymentId && paymentByProviderPaymentId.id !== currentPayment.id) {
              throw new InvalidCaptureError()
            }
          }

          if (currentPayment.status === 'REFUNDED') {
            throw new InvalidCaptureError()
          }

          const codPayment = await tx.payment.findFirst({
            where: {
              userId: currentPayment.userId,
              storeId: currentPayment.storeId,
              idempotencyKey: currentPayment.idempotencyKey,
              provider: 'COD',
              status: { in: ['PENDING_COLLECTION', 'COD_COLLECTED'] },
            },
          })
          if (codPayment) {
          await tx.payment.updateMany({
            where: {
              id: currentPayment.id,
              provider: 'RAZORPAY',
              providerOrderId,
            },
            data: {
              ...(providerPaymentId ? { providerPaymentId } : {}),
              status: 'CAPTURED',
            },
          })
          return LATE_RAZORPAY_PAYMENT_AFTER_COD
          }

          if (['FAILED', 'CANCELLED'].includes(currentPayment.status)) {
            throw new InvalidCaptureError()
          }
          await tx.payment.updateMany({
            where: {
              id: currentPayment.id,
              provider: 'RAZORPAY',
              providerOrderId,
              status: { in: ['CREATED', 'AUTHORIZED', 'CAPTURED'] },
            },
            data: {
              ...(providerPaymentId ? { providerPaymentId } : {}),
              status: 'CAPTURED',
            },
          })
          let orderId = currentPayment.orderId
          if (!orderId) {
            const checkoutRequest = {
              user: { id: currentPayment.userId },
              store: { id: currentPayment.storeId },
              body: { idempotencyKey: currentPayment.idempotencyKey },
            }
            const finalized = await finalizeOrder(tx, checkoutRequest, {
              idempotencyKey: currentPayment.idempotencyKey,
              requireIdempotency: true,
              checkoutSnapshot: currentPayment.checkoutSnapshot,
            })
            if (!finalized.created) throw new InvalidCaptureError()
            orderId = finalized.order.id
            await tx.payment.update({
              where: { id: currentPayment.id },
              data: { orderId },
            })
          }
          await enqueueShipment(tx, orderId)
          return null
        }, { isolationLevel: 'Serializable' })
        if (terminalRejectionReason) {
          return rejectClaimedWebhookEvent(prismaClient, {
            providerEventId,
            processingLeaseToken,
            reason: terminalRejectionReason,
            reconciliationDetails: lateRazorpayReconciliationDetails({
              providerOrderId,
              providerPaymentId,
              amount: paiseFromPaymentAmount(payment.amount),
              currency: payment.currency,
            }),
          })
        }
      } else if (eventType === 'payment.captured') {
        if (!payment) throw new InvalidCaptureError()
        const terminalRejectionReason = await prismaClient.$transaction(async (tx) => {
          const checkoutRequest = {
            user: { id: payment.userId },
            store: { id: payment.storeId },
            body: { idempotencyKey: payment.idempotencyKey },
          }
          await lockCheckout(tx, checkoutRequest)
          await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${payment.id} FOR UPDATE`

          const currentPayment = await tx.payment.findFirst({
            where: { id: payment.id, provider: 'RAZORPAY' },
          })
          const paymentByProviderPaymentId = await tx.payment.findFirst({
            where: { provider: 'RAZORPAY', providerPaymentId },
          })
          if (!currentPayment
            || currentPayment.providerOrderId !== providerOrderId
            || (currentPayment.providerPaymentId && currentPayment.providerPaymentId !== providerPaymentId)
            || (paymentByProviderPaymentId && paymentByProviderPaymentId.id !== currentPayment.id)
            || !Number.isSafeInteger(amount)
            || amount !== Math.round(Number(currentPayment.amount) * 100)
            || currency !== currentPayment.currency
            || !currentPayment.checkoutSnapshot
            || currentPayment.checkoutSnapshot.currency !== currentPayment.currency
            || amount !== Math.round(Number(currentPayment.checkoutSnapshot.total) * 100)
            || !currentPayment.idempotencyKey
            || !currentPayment.paymentAttemptKey) {
            throw new InvalidCaptureError()
          }

          const codPayment = await tx.payment.findFirst({
            where: {
              userId: currentPayment.userId,
              storeId: currentPayment.storeId,
              idempotencyKey: currentPayment.idempotencyKey,
              provider: 'COD',
              status: { in: ['PENDING_COLLECTION', 'COD_COLLECTED'] },
            },
          })
          if (codPayment) {
            await recordLateRazorpayPayment(tx, currentPayment, providerPaymentId, eventType)
            return LATE_RAZORPAY_PAYMENT_AFTER_COD
          }

          const processedRefunds = await tx.paymentRefund.findMany({
            where: { paymentId: currentPayment.id, status: 'PROCESSED' },
            select: { amountPaise: true },
          })
          const processedRefundTotalPaise = processedRefunds.reduce((total, row) => total + row.amountPaise, 0)
          const capturedPaymentAmountPaise = paiseFromPaymentAmount(currentPayment.amount)
          if (currentPayment.status === 'REFUNDED'
            && Number.isSafeInteger(processedRefundTotalPaise)
            && Number.isSafeInteger(capturedPaymentAmountPaise)
            && processedRefundTotalPaise === capturedPaymentAmountPaise) {
            return 'FULL_REFUND_PRECEDED_CAPTURE'
          }
          if (!['CREATED', 'AUTHORIZED', 'CAPTURED'].includes(currentPayment.status)) {
            throw new InvalidCaptureError()
          }
          if (Number.isSafeInteger(processedRefundTotalPaise)
            && processedRefundTotalPaise === capturedPaymentAmountPaise) {
            throw new InvalidCaptureError()
          }

          const captured = await tx.payment.updateMany({
            where: {
              id: currentPayment.id,
              provider: 'RAZORPAY',
              providerOrderId,
              status: { in: ['CREATED', 'AUTHORIZED', 'CAPTURED'] },
            },
            data: { providerPaymentId, status: 'CAPTURED' },
          })
          if (captured.count !== 1) throw new InvalidCaptureError()

          let orderId = currentPayment.orderId
          if (!orderId) {
            const finalized = await finalizeOrder(tx, checkoutRequest, {
              idempotencyKey: currentPayment.idempotencyKey,
              requireIdempotency: true,
              checkoutSnapshot: currentPayment.checkoutSnapshot,
            })
            if (!finalized.created) throw new InvalidCaptureError()
            orderId = finalized.order.id
            await tx.payment.update({
              where: { id: currentPayment.id },
              data: { orderId },
            })
          }
          const activeRefunds = await activeRefundsForPayment(tx, currentPayment.id)
          await enqueueShipment(tx, orderId)
          if (activeRefunds.length) {
            await updateShipmentForRefund(tx, { ...currentPayment, orderId }, true, clock())
          }
          const refunds = await tx.paymentRefund.findMany({
            where: { paymentId: currentPayment.id, status: 'PROCESSED' },
            select: { amountPaise: true },
          })
          const processedTotalPaise = refunds.reduce((total, row) => total + row.amountPaise, 0)
          const paymentAmountPaise = paiseFromPaymentAmount(currentPayment.amount)
          if (processedTotalPaise > 0
            && Number.isSafeInteger(processedTotalPaise)
            && processedTotalPaise <= paymentAmountPaise
            && processedTotalPaise === paymentAmountPaise) {
            await tx.payment.update({
              where: { id: currentPayment.id, status: 'CAPTURED' },
              data: { status: 'REFUNDED' },
            })
          }
          return null
        }, { isolationLevel: 'Serializable' })
        if (terminalRejectionReason) {
          const rejection = await rejectClaimedWebhookEvent(prismaClient, {
            providerEventId,
            processingLeaseToken,
            reason: terminalRejectionReason,
            ...(terminalRejectionReason === LATE_RAZORPAY_PAYMENT_AFTER_COD
              ? {
                  reconciliationDetails: lateRazorpayReconciliationDetails({
                    providerOrderId,
                    providerPaymentId,
                    amount,
                    currency,
                  }),
                }
              : {}),
          })
          return rejection
        }
      }

      const completed = await prismaClient.paymentWebhookEvent.updateMany({
        where: { provider: 'RAZORPAY', providerEventId, processingLeaseToken },
        data: {
          status: 'PROCESSED',
          rejectionReason: null,
          processedAt: clock(),
          failedAt: null,
          lastError: null,
        },
      })
      return { processed: completed.count === 1 }
    } catch (error) {
      await prismaClient.paymentWebhookEvent.updateMany({
        where: { provider: 'RAZORPAY', providerEventId, status: 'PROCESSING', processingLeaseToken },
        data: {
          status: 'FAILED',
          rejectionReason: null,
          failedAt: clock(),
          lastError: 'Webhook processing failed',
          ...(eventType === 'order.paid' && validReference(providerPaymentId)
            ? {
                reconciliationDetails: orderPaidInvestigationDetails({
                  providerOrderId,
                  providerPaymentId,
                  validationFailureReason: INVALID_ORDER_PAID_EVIDENCE,
                }),
              }
            : {}),
        },
      }).catch(() => {})
      throw error
    }
  },
})

export const createRazorpayWebhookHandler = ({ processor = createWebhookProcessor(), signatureVerifier = verifyRazorpayWebhookSignature } = {}) => async (req, res) => {
  const signature = req.get('x-razorpay-signature')
  const providerEventId = req.get('x-razorpay-event-id')?.trim()
  const rawBody = req.body

  if (!providerEventId || providerEventId.length > 256 || !Buffer.isBuffer(rawBody) || !signatureVerifier({ rawBody, signature })) {
    return res.status(400).json({ message: INVALID_WEBHOOK_MESSAGE })
  }

  let payload
  try {
    payload = JSON.parse(rawBody.toString('utf8'))
  } catch {
    return res.status(400).json({ message: INVALID_WEBHOOK_MESSAGE })
  }

  const details = extractWebhookDetails(payload)
  if (!details) {
    if (typeof payload?.event !== 'string' || payload.event.trim() !== 'order.paid') {
      return res.status(400).json({ message: INVALID_WEBHOOK_MESSAGE })
    }

    try {
      await processor.receive({
        providerEventId,
        eventType: 'order.paid',
        ...extractInvalidOrderPaidDetails(payload),
      })
    } catch {
      return res.status(500).json({ message: 'Webhook processing failed' })
    }
    return res.status(400).json({ message: INVALID_WEBHOOK_MESSAGE })
  }

  try {
    await processor.receive({ providerEventId, ...details })
    return res.status(200).json({ received: true })
  } catch (error) {
    if (error?.code === INVALID_CAPTURE_CODE) {
      return res.status(400).json({ message: INVALID_WEBHOOK_MESSAGE })
    }
    if (error?.code === INVALID_REFUND_CODE) {
      return res.status(400).json({ message: INVALID_WEBHOOK_MESSAGE })
    }
    return res.status(500).json({ message: 'Webhook processing failed' })
  }
}

export const receiveRazorpayWebhook = createRazorpayWebhookHandler()

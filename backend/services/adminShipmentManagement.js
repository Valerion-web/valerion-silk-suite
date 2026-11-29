const DECISIONS = new Set([
  'PROVIDER_ORDER_FOUND',
  'PROVIDER_ABSENCE_CONFIRMED',
  'OUTCOME_UNRESOLVED',
])
const REFUND_RECONCILIATION_MESSAGE = 'Payment refund requires manual fulfillment review.'
const PAYMENT_RECONCILIATION_MESSAGE = 'Payment eligibility must be verified before shipment retry.'
const SUBMISSION_RECONCILIATION_MESSAGE = 'Shiprocket submission outcome remains unresolved.'

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const providerIdentifier = (value) => {
  if (typeof value === 'string' && value.trim() && value.trim().length <= 128) return value.trim()
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  return null
}

const response = (res, status, message) => res.status(status).json({ message })

const paymentAllowsShipment = (payments, activeRefundPaymentIds) => {
  if (payments.length !== 1) return false
  const [payment] = payments
  if (payment.provider === 'RAZORPAY') {
    return payment.status === 'CAPTURED'
      && Boolean(payment.providerOrderId)
      && Boolean(payment.providerPaymentId)
      && !activeRefundPaymentIds.has(payment.id)
  }
  return payment.provider === 'COD'
    && payment.status === 'PENDING_COLLECTION'
    && !payment.providerOrderId
    && !payment.providerPaymentId
    && !payment.providerSignature
}

export const createAdminShipmentOperationsHandler = ({
  prismaClient,
  shipmentOperations,
  storeScope,
} = {}) => {
  if (
    !prismaClient?.shipment
    || typeof shipmentOperations?.getShipmentOperations !== 'function'
    || typeof storeScope !== 'function'
  ) {
    throw new TypeError('Prisma, shipment operations, and admin store scope are required')
  }

  return async (req, res, next) => {
    try {
      const shipmentId = Number(req.params.id)
      if (!Number.isSafeInteger(shipmentId) || shipmentId < 1) {
        return res.status(400).json({ message: 'Invalid shipment ID' })
      }

      const visible = await prismaClient.shipment.findFirst({
        where: { id: shipmentId, order: storeScope(req) },
        select: {
          id: true,
          submissionState: true,
          attemptCount: true,
          status: true,
          processingStartedAt: true,
          processingLeaseToken: true,
          reconciliationAudits: {
            orderBy: { createdAt: 'desc' },
            include: { administrator: { select: { id: true, name: true, email: true } } },
          },
        },
      })
      if (!visible) return res.status(404).json({ message: 'Shipment not found' })

      const shipment = await shipmentOperations.getShipmentOperations(shipmentId)
      if (!shipment) return res.status(404).json({ message: 'Shipment not found' })
      return res.json({
        shipment: {
          ...shipment,
          submissionState: visible.submissionState,
          attemptCount: visible.attemptCount,
          processingStartedAt: visible.processingStartedAt,
          submissionInFlight: Boolean(visible.processingLeaseToken || visible.processingStartedAt),
          canReconcile: req.adminContext?.role === 'SUPER_ADMIN',
          canReleaseAbandonedWorkerLease: req.adminContext?.role === 'SUPER_ADMIN',
          ...(req.adminContext?.role === 'SUPER_ADMIN'
            ? { processingLeaseToken: visible.processingLeaseToken }
            : {}),
          reconciliationAudits: visible.reconciliationAudits,
        },
      })
    } catch (error) {
      return next(error)
    }
  }
}

export const createAbandonedShipmentWorkerLeaseReleaseHandler = ({
  prismaClient,
  storeScope,
  clock = () => new Date(),
} = {}) => {
  if (
    !prismaClient?.shipment
    || !prismaClient?.payment
    || !prismaClient?.shipmentReconciliationAudit
    || typeof prismaClient.$transaction !== 'function'
    || typeof storeScope !== 'function'
    || typeof clock !== 'function'
  ) {
    throw new TypeError('Prisma, shipment recovery models, and admin store scope are required')
  }

  return async (req, res, next) => {
    const shipmentId = Number(req.params.id)
    if (!Number.isSafeInteger(shipmentId) || shipmentId < 1) {
      return response(res, 400, 'Invalid shipment ID')
    }
    if (req.adminContext?.role !== 'SUPER_ADMIN') {
      return response(res, 403, 'SUPER_ADMIN access required')
    }

    const administratorId = req.user?.id
    if (!Number.isSafeInteger(administratorId) || administratorId < 1) {
      return response(res, 401, 'Authenticated administrator identity is unavailable')
    }

    const body = req.body
    const allowedFields = new Set([
      'action',
      'workersStoppedAndRestartPrevented',
      'reason',
      'evidenceReference',
      'expectedStatus',
      'expectedSubmissionState',
      'expectedAttemptCount',
      'expectedProcessingStartedAt',
      'expectedProcessingLeaseToken',
    ])
    if (!isRecord(body)
      || Object.keys(body).some((field) => !allowedFields.has(field))
      || body.action !== 'RELEASE_ABANDONED_WORKER_LEASE'
      || body.workersStoppedAndRestartPrevented !== true
      || typeof body.reason !== 'string'
      || !body.reason.trim()
      || body.reason.trim().length > 2_000
      || typeof body.evidenceReference !== 'string'
      || !body.evidenceReference.trim()
      || body.evidenceReference.trim().length > 2_000
      || !['SUBMISSION_AUTHORIZED', 'RECONCILIATION_REQUIRED'].includes(body.expectedStatus)
      || body.expectedSubmissionState !== 'IN_FLIGHT'
      || !Number.isSafeInteger(body.expectedAttemptCount)
      || body.expectedAttemptCount < 0
      || (body.expectedProcessingStartedAt !== null
        && (typeof body.expectedProcessingStartedAt !== 'string'
          || !Number.isFinite(Date.parse(body.expectedProcessingStartedAt))))
      || (body.expectedProcessingLeaseToken !== null
        && (typeof body.expectedProcessingLeaseToken !== 'string'
          || !body.expectedProcessingLeaseToken.trim()))
      || (body.expectedProcessingStartedAt === null
        && body.expectedProcessingLeaseToken === null)
    ) {
      return response(res, 400, 'Worker-stop confirmation, reason, evidence, and expected lease state are required')
    }

    try {
      const result = await prismaClient.$transaction(async (transaction) => {
        const scope = storeScope(req)
        const initial = await transaction.shipment.findFirst({
          where: { id: shipmentId, order: scope },
          select: { id: true, orderId: true },
        })
        if (!initial) return { status: 404, message: 'Shipment not found' }

        const payments = await transaction.payment.findMany({
          where: { orderId: initial.orderId },
          select: { id: true, provider: true },
        })
        if (payments.some((payment) => payment.provider === 'RAZORPAY')) {
          await transaction.$queryRaw`
            SELECT "id" FROM "Payment"
            WHERE "orderId" = ${initial.orderId} AND "provider" = 'RAZORPAY'
            ORDER BY "id" FOR UPDATE
          `
        }
        await transaction.$queryRaw`
          SELECT "id" FROM "Shipment" WHERE "id" = ${shipmentId} FOR UPDATE
        `

        const shipment = await transaction.shipment.findFirst({
          where: { id: shipmentId, order: scope },
          select: {
            id: true,
            orderId: true,
            status: true,
            submissionState: true,
            attemptCount: true,
            processingStartedAt: true,
            processingLeaseToken: true,
            shiprocketOrderId: true,
            shiprocketShipmentId: true,
          },
        })
        if (!shipment) return { status: 404, message: 'Shipment not found' }

        if (shipment.status !== body.expectedStatus
          || shipment.submissionState !== body.expectedSubmissionState
          || shipment.attemptCount !== body.expectedAttemptCount
          || shipment.processingLeaseToken !== body.expectedProcessingLeaseToken
          || (shipment.processingStartedAt?.toISOString() ?? null) !== body.expectedProcessingStartedAt
        ) {
          return { status: 409, message: 'Shipment or worker lease changed; refresh and review its current state' }
        }
        if (!['SUBMISSION_AUTHORIZED', 'RECONCILIATION_REQUIRED'].includes(shipment.status)
          || shipment.submissionState !== 'IN_FLIGHT'
          || (!shipment.processingLeaseToken && !shipment.processingStartedAt)
        ) {
          return { status: 409, message: 'Shipment has no abandoned in-flight worker lease to release' }
        }

        const updated = await transaction.shipment.updateMany({
          where: {
            id: shipment.id,
            status: shipment.status,
            submissionState: 'IN_FLIGHT',
            attemptCount: shipment.attemptCount,
            processingStartedAt: shipment.processingStartedAt,
            processingLeaseToken: shipment.processingLeaseToken,
            shiprocketOrderId: shipment.shiprocketOrderId,
            shiprocketShipmentId: shipment.shiprocketShipmentId,
          },
          data: {
            status: 'RECONCILIATION_REQUIRED',
            submissionState: 'UNKNOWN',
            processingStartedAt: null,
            processingLeaseToken: null,
          },
        })
        if (updated.count !== 1) {
          return { status: 409, message: 'Shipment changed during worker lease recovery; refresh and retry' }
        }

        const audit = await transaction.shipmentReconciliationAudit.create({
          data: {
            shipmentId: shipment.id,
            administratorId,
            attemptCount: shipment.attemptCount,
            decision: 'OUTCOME_UNRESOLVED',
            reason: `Abandoned worker lease released; provider outcome remains unknown. ${body.reason.trim()}`,
            evidenceReference: body.evidenceReference.trim(),
            createdAt: clock(),
          },
        })
        return {
          status: 200,
          audit,
          shipment: {
            status: 'RECONCILIATION_REQUIRED',
            submissionState: 'UNKNOWN',
            attemptCount: shipment.attemptCount,
            shiprocketOrderId: shipment.shiprocketOrderId,
            shiprocketShipmentId: shipment.shiprocketShipmentId,
            processingStartedAt: null,
            processingLeaseToken: null,
          },
        }
      })

      if (result.status !== 200) return response(res, result.status, result.message)
      return res.json({
        outcome: 'WORKER_LEASE_RELEASED',
        message: 'Worker lease released. Provider outcome remains unknown. Provider reconciliation is required before any retry.',
        shipment: result.shipment,
        audit: result.audit,
      })
    } catch (error) {
      return next(error)
    }
  }
}

export const createAdminShipmentReconciliationHandler = ({
  prismaClient,
  storeScope,
  clock = () => new Date(),
} = {}) => {
  if (
    !prismaClient?.shipment
    || !prismaClient?.payment
    || !prismaClient?.paymentRefund
    || !prismaClient?.shipmentReconciliationAudit
    || typeof prismaClient.$transaction !== 'function'
    || typeof storeScope !== 'function'
    || typeof clock !== 'function'
  ) {
    throw new TypeError('Prisma, shipment reconciliation models, and admin store scope are required')
  }

  return async (req, res, next) => {
    const shipmentId = Number(req.params.id)
    if (!Number.isSafeInteger(shipmentId) || shipmentId < 1) {
      return response(res, 400, 'Invalid shipment ID')
    }

    const administratorId = req.user?.id
    if (!Number.isSafeInteger(administratorId) || administratorId < 1) {
      return response(res, 401, 'Authenticated administrator identity is unavailable')
    }

    const body = req.body
    const allowedFields = new Set([
      'decision',
      'reason',
      'evidenceReference',
      'expectedStatus',
      'expectedSubmissionState',
      'expectedAttemptCount',
      'providerOrderId',
      'providerShipmentId',
    ])
    if (!isRecord(body)
      || Object.keys(body).some((field) => !allowedFields.has(field))
      || !DECISIONS.has(body.decision)
      || typeof body.reason !== 'string'
      || !body.reason.trim()
      || body.reason.trim().length > 2_000
      || typeof body.evidenceReference !== 'string'
      || !body.evidenceReference.trim()
      || body.evidenceReference.trim().length > 2_000
      || !['SUBMISSION_AUTHORIZED', 'RECONCILIATION_REQUIRED'].includes(body.expectedStatus)
      || !['IN_FLIGHT', 'UNKNOWN', 'CONFIRMED_CREATED'].includes(body.expectedSubmissionState)
      || !Number.isSafeInteger(body.expectedAttemptCount)
      || body.expectedAttemptCount < 0
    ) {
      return response(res, 400, 'A decision, reason, evidence reference, and expected shipment state are required')
    }

    const providerOrderId = body.providerOrderId === undefined
      ? null
      : providerIdentifier(body.providerOrderId)
    const providerShipmentId = body.providerShipmentId === undefined
      ? null
      : providerIdentifier(body.providerShipmentId)
    if ((body.providerOrderId !== undefined && !providerOrderId)
      || (body.providerShipmentId !== undefined && !providerShipmentId)
      || (body.decision === 'PROVIDER_ORDER_FOUND' && !providerOrderId)
      || (body.decision !== 'PROVIDER_ORDER_FOUND'
        && (body.providerOrderId !== undefined || body.providerShipmentId !== undefined))
    ) {
      return response(res, 400, 'Provider identifiers are required only when confirming a provider order')
    }

    try {
      const result = await prismaClient.$transaction(async (transaction) => {
        const scope = storeScope(req)
        const initial = await transaction.shipment.findFirst({
          where: { id: shipmentId, order: scope },
          select: { id: true, orderId: true },
        })
        if (!initial) return { status: 404, message: 'Shipment not found' }

        const initialPayments = await transaction.payment.findMany({
          where: { orderId: initial.orderId },
          select: { id: true, provider: true },
        })
        if (initialPayments.some((payment) => payment.provider === 'RAZORPAY')) {
          await transaction.$queryRaw`
            SELECT "id" FROM "Payment"
            WHERE "orderId" = ${initial.orderId} AND "provider" = 'RAZORPAY'
            ORDER BY "id" FOR UPDATE
          `
        }
        await transaction.$queryRaw`
          SELECT "id" FROM "Shipment" WHERE "id" = ${shipmentId} FOR UPDATE
        `

        const shipment = await transaction.shipment.findFirst({
          where: { id: shipmentId, order: scope },
          select: {
            id: true,
            orderId: true,
            status: true,
            submissionState: true,
            attemptCount: true,
            shiprocketOrderId: true,
            shiprocketShipmentId: true,
            processingStartedAt: true,
            processingLeaseToken: true,
            lastError: true,
          },
        })
        if (!shipment) return { status: 404, message: 'Shipment not found' }

        if (shipment.status !== body.expectedStatus
          || shipment.submissionState !== body.expectedSubmissionState
          || shipment.attemptCount !== body.expectedAttemptCount
        ) {
          return { status: 409, message: 'Shipment changed; refresh and review its current state' }
        }
        if (!['SUBMISSION_AUTHORIZED', 'RECONCILIATION_REQUIRED'].includes(shipment.status)
          || !['IN_FLIGHT', 'UNKNOWN', 'CONFIRMED_CREATED'].includes(shipment.submissionState)
        ) {
          return { status: 409, message: 'Shipment is not in a reconcilable submission state' }
        }
        if (shipment.processingLeaseToken || shipment.processingStartedAt) {
          return {
            status: 409,
            message: 'A shipment submission may still be in flight; no reconciliation decision can release it',
          }
        }
        if (body.decision === 'PROVIDER_ABSENCE_CONFIRMED'
          && (shipment.shiprocketOrderId || shipment.shiprocketShipmentId)
        ) {
          return {
            status: 409,
            message: 'Recorded provider identifiers must be reconciled, not cleared as absent',
          }
        }
        if (body.decision === 'PROVIDER_ORDER_FOUND'
          && ((shipment.shiprocketOrderId && shipment.shiprocketOrderId !== providerOrderId)
            || (providerShipmentId
              && shipment.shiprocketShipmentId
              && shipment.shiprocketShipmentId !== providerShipmentId))
        ) {
          return { status: 409, message: 'Provider identifiers conflict with the recorded shipment' }
        }

        const payments = await transaction.payment.findMany({
          where: { orderId: shipment.orderId },
          select: {
            id: true,
            provider: true,
            status: true,
            providerOrderId: true,
            providerPaymentId: true,
            providerSignature: true,
          },
        })
        const razorpayPaymentIds = payments
          .filter((payment) => payment.provider === 'RAZORPAY')
          .map((payment) => payment.id)
        const activeRefunds = razorpayPaymentIds.length
          ? await transaction.paymentRefund.findMany({
            where: {
              paymentId: { in: razorpayPaymentIds },
              status: { in: ['PENDING', 'PROCESSED'] },
            },
            select: { paymentId: true },
          })
          : []
        const activeRefundPaymentIds = new Set(activeRefunds.map((refund) => refund.paymentId))
        const hasActiveRefund = activeRefundPaymentIds.size > 0
        const refundHold = hasActiveRefund
          || payments.some((payment) => payment.provider === 'RAZORPAY' && payment.status === 'REFUNDED')

        let shipmentData
        if (body.decision === 'PROVIDER_ORDER_FOUND') {
          const nextOrderId = shipment.shiprocketOrderId || providerOrderId
          const nextShipmentId = shipment.shiprocketShipmentId || providerShipmentId
          const keepRefundHold = refundHold || shipment.lastError === REFUND_RECONCILIATION_MESSAGE
          shipmentData = {
            status: keepRefundHold || !nextShipmentId ? 'RECONCILIATION_REQUIRED' : 'CREATED',
            submissionState: 'CONFIRMED_CREATED',
            shiprocketOrderId: nextOrderId,
            ...(nextShipmentId ? { shiprocketShipmentId: nextShipmentId } : {}),
            lastError: keepRefundHold
              ? shipment.lastError || REFUND_RECONCILIATION_MESSAGE
              : nextShipmentId ? null : 'Shiprocket order is confirmed; shipment identifier is pending.',
          }
        } else if (body.decision === 'PROVIDER_ABSENCE_CONFIRMED') {
          const paymentAllowsRetry = paymentAllowsShipment(payments, activeRefundPaymentIds)
          const activeRefundHold = hasActiveRefund
            || shipment.lastError === REFUND_RECONCILIATION_MESSAGE
          shipmentData = {
            submissionState: 'CONFIRMED_ABSENT',
            status: !activeRefundHold && paymentAllowsRetry ? 'PENDING' : 'RECONCILIATION_REQUIRED',
            lastError: activeRefundHold
              ? REFUND_RECONCILIATION_MESSAGE
              : paymentAllowsRetry ? null : PAYMENT_RECONCILIATION_MESSAGE,
            ...(!activeRefundHold && paymentAllowsRetry ? { nextAttemptAt: clock() } : {}),
          }
        } else {
          shipmentData = {
            status: 'RECONCILIATION_REQUIRED',
            submissionState: shipment.shiprocketOrderId || shipment.shiprocketShipmentId
              ? 'CONFIRMED_CREATED'
              : 'UNKNOWN',
            lastError: shipment.lastError === REFUND_RECONCILIATION_MESSAGE
              ? shipment.lastError
              : SUBMISSION_RECONCILIATION_MESSAGE,
          }
        }

        const updated = await transaction.shipment.updateMany({
          where: {
            id: shipment.id,
            status: shipment.status,
            submissionState: shipment.submissionState,
            attemptCount: shipment.attemptCount,
            processingLeaseToken: null,
            processingStartedAt: null,
            shiprocketOrderId: shipment.shiprocketOrderId,
            shiprocketShipmentId: shipment.shiprocketShipmentId,
          },
          data: shipmentData,
        })
        if (updated.count !== 1) {
          return { status: 409, message: 'Shipment changed during reconciliation; refresh and retry' }
        }

        const audit = await transaction.shipmentReconciliationAudit.create({
          data: {
            shipmentId: shipment.id,
            administratorId,
            attemptCount: shipment.attemptCount,
            decision: body.decision,
            reason: body.reason.trim(),
            evidenceReference: body.evidenceReference.trim(),
            createdAt: clock(),
          },
        })
        return { status: 200, shipmentData, audit }
      })

      if (result.status !== 200) return response(res, result.status, result.message)
      return res.json({ outcome: 'RECONCILED', shipment: result.shipmentData, audit: result.audit })
    } catch (error) {
      return next(error)
    }
  }
}

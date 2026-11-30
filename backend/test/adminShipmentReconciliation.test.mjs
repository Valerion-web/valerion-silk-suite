import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import {
  createAbandonedShipmentWorkerLeaseReleaseHandler,
  createAdminShipmentReconciliationHandler,
} from '../services/adminShipmentManagement.js'

const now = new Date('2026-11-29T07:00:00.000Z')
const refundHoldMessage = 'Payment refund requires manual fulfillment review.'

const makeHarness = ({
  storeId = 8,
  shipment = {},
  payments = [],
  refunds = [],
  auditCreateError = null,
} = {}) => {
  const state = {
    shipment: {
      id: 12,
      orderId: 99,
      storeId,
      status: 'RECONCILIATION_REQUIRED',
      submissionState: 'UNKNOWN',
      attemptCount: 2,
      shiprocketOrderId: null,
      shiprocketShipmentId: null,
      processingStartedAt: null,
      processingLeaseToken: null,
      lastError: 'Shiprocket order creation outcome is uncertain.',
      ...shipment,
    },
    payments: payments.length ? payments : [{
      id: 44,
      orderId: 99,
      provider: 'RAZORPAY',
      status: 'CAPTURED',
      providerOrderId: 'razorpay-order',
      providerPaymentId: 'razorpay-payment',
      providerSignature: null,
    }],
    refunds: [...refunds],
    audits: [],
    lockOrder: [],
  }

  const transaction = {
    shipment: {
      findFirst: async ({ where }) => (
        state.shipment.id === where.id && where.order.storeId === state.shipment.storeId
          ? structuredClone(state.shipment)
          : null
      ),
      updateMany: async ({ where, data }) => {
        const row = state.shipment
        const sameProcessingStartedAt = row.processingStartedAt === where.processingStartedAt
          || (row.processingStartedAt instanceof Date
            && where.processingStartedAt instanceof Date
            && row.processingStartedAt.getTime() === where.processingStartedAt.getTime())
        const matches = row.id === where.id
          && row.status === where.status
          && row.submissionState === where.submissionState
          && row.attemptCount === where.attemptCount
          && row.processingLeaseToken === where.processingLeaseToken
          && sameProcessingStartedAt
          && row.shiprocketOrderId === where.shiprocketOrderId
          && row.shiprocketShipmentId === where.shiprocketShipmentId
        if (!matches) return { count: 0 }
        Object.assign(row, data)
        return { count: 1 }
      },
    },
    payment: {
      findMany: async ({ where }) => state.payments
        .filter((payment) => payment.orderId === where.orderId)
        .map((payment) => structuredClone(payment)),
    },
    paymentRefund: {
      findMany: async ({ where }) => state.refunds
        .filter((refund) => where.paymentId.in.includes(refund.paymentId)
          && where.status.in.includes(refund.status))
        .map(({ paymentId }) => ({ paymentId })),
    },
    shipmentReconciliationAudit: {
      create: async ({ data }) => {
        if (auditCreateError) throw auditCreateError
        const audit = { id: state.audits.length + 1, ...structuredClone(data) }
        state.audits.push(audit)
        return structuredClone(audit)
      },
    },
    $queryRaw: async (strings) => {
      const query = strings.join(' ')
      if (query.includes('FROM "Payment"')) state.lockOrder.push('Payment')
      if (query.includes('FROM "Shipment"')) state.lockOrder.push('Shipment')
      return []
    },
  }

  const prismaClient = {
    ...transaction,
    $transaction: async (callback) => {
      const snapshot = structuredClone(state)
      try {
        return await callback(transaction)
      } catch (error) {
        Object.assign(state, snapshot)
        throw error
      }
    },
  }
  const handler = createAdminShipmentReconciliationHandler({
    prismaClient,
    storeScope: (req) => ({ storeId: req.store.id }),
    clock: () => new Date(now),
  })
  const releaseLeaseHandler = createAbandonedShipmentWorkerLeaseReleaseHandler({
    prismaClient,
    storeScope: (req) => ({ storeId: req.store.id }),
    clock: () => new Date(now),
  })

  const invoke = async (body, { requestStoreId = 8, administratorId = 21, shipmentId = '12' } = {}) => {
    const res = {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code
        return this
      },
      json(value) {
        this.body = value
        return this
      },
    }
    let forwardedError
    await handler(
      { params: { id: shipmentId }, body, user: { id: administratorId }, store: { id: requestStoreId } },
      res,
      (error) => { forwardedError = error },
    )
    return { res, forwardedError }
  }

  const invokeLeaseRelease = async (
    body,
    {
      requestStoreId = 8,
      administratorId = 21,
      adminRole = 'SUPER_ADMIN',
      shipmentId = '12',
    } = {},
  ) => {
    const res = {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code
        return this
      },
      json(value) {
        this.body = value
        return this
      },
    }
    let forwardedError
    await releaseLeaseHandler(
      {
        params: { id: shipmentId },
        body,
        user: { id: administratorId },
        adminContext: { role: adminRole },
        store: { id: requestStoreId },
      },
      res,
      (error) => { forwardedError = error },
    )
    return { res, forwardedError }
  }

  return { invoke, invokeLeaseRelease, state }
}

const expected = {
  expectedStatus: 'RECONCILIATION_REQUIRED',
  expectedSubmissionState: 'UNKNOWN',
  expectedAttemptCount: 2,
}

const decision = (fields) => ({
  decision: 'OUTCOME_UNRESOLVED',
  reason: 'Reviewed provider submission record.',
  evidenceReference: 'case-123',
  ...expected,
  ...fields,
})

const leaseReleaseRequest = (fields = {}) => ({
  action: 'RELEASE_ABANDONED_WORKER_LEASE',
  workersStoppedAndRestartPrevented: true,
  reason: 'All shipment workers were stopped and restart was disabled.',
  evidenceReference: 'worker-stop-record-456',
  expectedStatus: 'SUBMISSION_AUTHORIZED',
  expectedSubmissionState: 'IN_FLIGHT',
  expectedAttemptCount: 2,
  expectedProcessingStartedAt: now.toISOString(),
  expectedProcessingLeaseToken: 'worker-lease-123',
  ...fields,
})

test('provider order found records its ID even when shipment ID is not yet available', async () => {
  const harness = makeHarness()
  const { res } = await harness.invoke(decision({
    decision: 'PROVIDER_ORDER_FOUND',
    providerOrderId: 'shiprocket-order-123',
  }))

  assert.equal(res.statusCode, 200)
  assert.equal(harness.state.shipment.status, 'RECONCILIATION_REQUIRED')
  assert.equal(harness.state.shipment.submissionState, 'CONFIRMED_CREATED')
  assert.equal(harness.state.shipment.shiprocketOrderId, 'shiprocket-order-123')
  assert.equal(harness.state.shipment.shiprocketShipmentId, null)
  assert.deepEqual(harness.state.lockOrder, ['Payment', 'Shipment'])
  assert.deepEqual(harness.state.audits[0], {
    id: 1,
    shipmentId: 12,
    administratorId: 21,
    attemptCount: 2,
    decision: 'PROVIDER_ORDER_FOUND',
    reason: 'Reviewed provider submission record.',
    evidenceReference: 'case-123',
    createdAt: now,
  })
})

test('confirmed provider absence enables a safe retry when payment is eligible', async () => {
  const harness = makeHarness()
  const { res } = await harness.invoke(decision({ decision: 'PROVIDER_ABSENCE_CONFIRMED' }))

  assert.equal(res.statusCode, 200)
  assert.equal(harness.state.shipment.status, 'PENDING')
  assert.equal(harness.state.shipment.submissionState, 'CONFIRMED_ABSENT')
  assert.equal(harness.state.shipment.nextAttemptAt.getTime(), now.getTime())
  assert.equal(harness.state.audits[0].decision, 'PROVIDER_ABSENCE_CONFIRMED')
})

test('confirmed provider absence preserves the existing COD collection obligation', async () => {
  const harness = makeHarness({
    payments: [{
      id: 45,
      orderId: 99,
      provider: 'COD',
      status: 'PENDING_COLLECTION',
      providerOrderId: null,
      providerPaymentId: null,
      providerSignature: null,
    }],
  })
  const { res } = await harness.invoke(decision({ decision: 'PROVIDER_ABSENCE_CONFIRMED' }))

  assert.equal(res.statusCode, 200)
  assert.equal(harness.state.shipment.status, 'PENDING')
  assert.equal(harness.state.shipment.submissionState, 'CONFIRMED_ABSENT')
  assert.deepEqual(harness.state.lockOrder, ['Shipment'])
})

test('unknown outcome stays reconciliation-required and non-claimable', async () => {
  const harness = makeHarness()
  const { res } = await harness.invoke(decision({ decision: 'OUTCOME_UNRESOLVED' }))

  assert.equal(res.statusCode, 200)
  assert.equal(harness.state.shipment.status, 'RECONCILIATION_REQUIRED')
  assert.equal(harness.state.shipment.submissionState, 'UNKNOWN')
  assert.equal(harness.state.shipment.shiprocketOrderId, null)
  assert.equal(harness.state.audits[0].decision, 'OUTCOME_UNRESOLVED')
})

test('active pending or processed refund prevents a confirmed absence decision from releasing a retry', async (t) => {
  for (const refundStatus of ['PENDING', 'PROCESSED']) {
    await t.test(refundStatus, async () => {
      const harness = makeHarness({
        refunds: [{ paymentId: 44, status: refundStatus }],
        shipment: { lastError: refundHoldMessage },
      })
      const { res } = await harness.invoke(decision({ decision: 'PROVIDER_ABSENCE_CONFIRMED' }))

      assert.equal(res.statusCode, 200)
      assert.equal(harness.state.shipment.status, 'RECONCILIATION_REQUIRED')
      assert.equal(harness.state.shipment.submissionState, 'CONFIRMED_ABSENT')
      assert.equal(harness.state.shipment.lastError, refundHoldMessage)
      assert.equal(harness.state.shipment.nextAttemptAt, undefined)
    })
  }
})

test('stale expected state or attempt count is rejected without writes', async () => {
  const harness = makeHarness()
  const { res } = await harness.invoke(decision({
    decision: 'PROVIDER_ABSENCE_CONFIRMED',
    expectedAttemptCount: 1,
  }))

  assert.equal(res.statusCode, 409)
  assert.equal(harness.state.shipment.submissionState, 'UNKNOWN')
  assert.equal(harness.state.audits.length, 0)
})

test('shipment reconciliation is isolated to the selected store', async () => {
  const harness = makeHarness()
  const { res } = await harness.invoke(decision({ decision: 'OUTCOME_UNRESOLVED' }), {
    requestStoreId: 9,
  })

  assert.equal(res.statusCode, 404)
  assert.equal(harness.state.audits.length, 0)
})

test('active submission lease rejects every state-changing reconciliation decision', async () => {
  const harness = makeHarness({
    shipment: {
      status: 'SUBMISSION_AUTHORIZED',
      submissionState: 'IN_FLIGHT',
      processingLeaseToken: 'active-lease',
      processingStartedAt: now,
    },
  })
  const { res } = await harness.invoke(decision({
    decision: 'PROVIDER_ABSENCE_CONFIRMED',
    expectedStatus: 'SUBMISSION_AUTHORIZED',
    expectedSubmissionState: 'IN_FLIGHT',
  }))

  assert.equal(res.statusCode, 409)
  assert.equal(harness.state.shipment.status, 'SUBMISSION_AUTHORIZED')
  assert.equal(harness.state.shipment.submissionState, 'IN_FLIGHT')
  assert.equal(harness.state.audits.length, 0)
})

test('super-admin can release an abandoned worker lease without making the shipment claimable', async () => {
  const harness = makeHarness({
    shipment: {
      status: 'SUBMISSION_AUTHORIZED',
      submissionState: 'IN_FLIGHT',
      processingLeaseToken: 'worker-lease-123',
      processingStartedAt: now,
      shiprocketOrderId: 'existing-order-id',
      shiprocketShipmentId: null,
    },
  })
  const { res } = await harness.invokeLeaseRelease(leaseReleaseRequest())

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.outcome, 'WORKER_LEASE_RELEASED')
  assert.equal(res.body.message, 'Worker lease released. Provider outcome remains unknown. Provider reconciliation is required before any retry.')
  assert.equal(harness.state.shipment.status, 'RECONCILIATION_REQUIRED')
  assert.equal(harness.state.shipment.submissionState, 'UNKNOWN')
  assert.equal(harness.state.shipment.attemptCount, 2)
  assert.equal(harness.state.shipment.processingStartedAt, null)
  assert.equal(harness.state.shipment.processingLeaseToken, null)
  assert.equal(harness.state.shipment.shiprocketOrderId, 'existing-order-id')
  assert.equal(harness.state.shipment.shiprocketShipmentId, null)
  assert.equal(harness.state.audits.length, 1)
  assert.equal(harness.state.audits[0].decision, 'OUTCOME_UNRESOLVED')
  assert.match(harness.state.audits[0].reason, /Abandoned worker lease released; provider outcome remains unknown\./)
  assert.equal(harness.state.audits[0].administratorId, 21)
  assert.deepEqual(harness.state.lockOrder, ['Payment', 'Shipment'])
})

test('worker lease release requires explicit stopped-and-restart-prevented confirmation', async () => {
  const harness = makeHarness({
    shipment: {
      status: 'SUBMISSION_AUTHORIZED',
      submissionState: 'IN_FLIGHT',
      processingLeaseToken: 'worker-lease-123',
      processingStartedAt: now,
    },
  })
  const { res } = await harness.invokeLeaseRelease(leaseReleaseRequest({
    workersStoppedAndRestartPrevented: false,
  }))

  assert.equal(res.statusCode, 400)
  assert.equal(harness.state.shipment.processingLeaseToken, 'worker-lease-123')
  assert.equal(harness.state.shipment.status, 'SUBMISSION_AUTHORIZED')
  assert.equal(harness.state.audits.length, 0)
})

test('worker lease release requires reason and termination evidence', async (t) => {
  for (const fields of [
    { reason: ' ' },
    { evidenceReference: '' },
  ]) {
    await t.test(JSON.stringify(fields), async () => {
      const harness = makeHarness({
        shipment: {
          status: 'SUBMISSION_AUTHORIZED',
          submissionState: 'IN_FLIGHT',
          processingLeaseToken: 'worker-lease-123',
          processingStartedAt: now,
        },
      })
      const { res } = await harness.invokeLeaseRelease(leaseReleaseRequest(fields))

      assert.equal(res.statusCode, 400)
      assert.equal(harness.state.shipment.processingLeaseToken, 'worker-lease-123')
      assert.equal(harness.state.audits.length, 0)
    })
  }
})

test('worker lease release rejects non-super-admin and cross-store requests', async (t) => {
  for (const options of [
    { adminRole: 'ORDER_MANAGER' },
    { requestStoreId: 9 },
  ]) {
    await t.test(JSON.stringify(options), async () => {
      const harness = makeHarness({
        shipment: {
          status: 'SUBMISSION_AUTHORIZED',
          submissionState: 'IN_FLIGHT',
          processingLeaseToken: 'worker-lease-123',
          processingStartedAt: now,
        },
      })
      const { res } = await harness.invokeLeaseRelease(leaseReleaseRequest(), options)

      assert.equal(res.statusCode, options.requestStoreId ? 404 : 403)
      assert.equal(harness.state.shipment.processingLeaseToken, 'worker-lease-123')
      assert.equal(harness.state.audits.length, 0)
    })
  }
})

test('worker lease release rejects stale status or attempt observations', async (t) => {
  for (const fields of [
    { expectedAttemptCount: 1 },
    { expectedStatus: 'RECONCILIATION_REQUIRED' },
    { expectedProcessingLeaseToken: 'stale-worker-token' },
    { expectedProcessingStartedAt: '2026-11-29T06:59:00.000Z' },
  ]) {
    await t.test(JSON.stringify(fields), async () => {
      const harness = makeHarness({
        shipment: {
          status: 'SUBMISSION_AUTHORIZED',
          submissionState: 'IN_FLIGHT',
          processingLeaseToken: 'worker-lease-123',
          processingStartedAt: now,
        },
      })
      const { res } = await harness.invokeLeaseRelease(leaseReleaseRequest(fields))

      assert.equal(res.statusCode, 409)
      assert.equal(harness.state.shipment.processingLeaseToken, 'worker-lease-123')
      assert.equal(harness.state.audits.length, 0)
    })
  }
})

test('worker lease release preserves active refund holds and shipment identifiers', async () => {
  const harness = makeHarness({
    refunds: [{ paymentId: 44, status: 'PENDING' }],
    shipment: {
      status: 'RECONCILIATION_REQUIRED',
      submissionState: 'IN_FLIGHT',
      processingLeaseToken: 'worker-lease-123',
      processingStartedAt: now,
      lastError: refundHoldMessage,
      shiprocketOrderId: 'existing-order-id',
      shiprocketShipmentId: 'existing-shipment-id',
    },
  })
  const { res } = await harness.invokeLeaseRelease(leaseReleaseRequest({
    expectedStatus: 'RECONCILIATION_REQUIRED',
    expectedProcessingLeaseToken: 'worker-lease-123',
  }))

  assert.equal(res.statusCode, 200)
  assert.equal(harness.state.shipment.status, 'RECONCILIATION_REQUIRED')
  assert.equal(harness.state.shipment.submissionState, 'UNKNOWN')
  assert.equal(harness.state.shipment.lastError, refundHoldMessage)
  assert.equal(harness.state.shipment.shiprocketOrderId, 'existing-order-id')
  assert.equal(harness.state.shipment.shiprocketShipmentId, 'existing-shipment-id')
  assert.equal(harness.state.shipment.nextAttemptAt, undefined)
})

test('worker lease release rolls back shipment changes if the audit insert fails', async () => {
  const auditError = new Error('audit insert failed')
  const harness = makeHarness({
    auditCreateError: auditError,
    shipment: {
      status: 'SUBMISSION_AUTHORIZED',
      submissionState: 'IN_FLIGHT',
      processingLeaseToken: 'worker-lease-123',
      processingStartedAt: now,
    },
  })
  const { forwardedError } = await harness.invokeLeaseRelease(leaseReleaseRequest())

  assert.equal(forwardedError, auditError)
  assert.equal(harness.state.shipment.status, 'SUBMISSION_AUTHORIZED')
  assert.equal(harness.state.shipment.submissionState, 'IN_FLIGHT')
  assert.equal(harness.state.shipment.processingLeaseToken, 'worker-lease-123')
  assert.equal(harness.state.audits.length, 0)
})

test('worker lease recovery calls no provider and exposes no unrestricted retry action', async () => {
  const serviceSource = await readFile(new URL('../services/adminShipmentManagement.js', import.meta.url), 'utf8')
  const uiSource = await readFile(new URL('../../src/components/admin/ShipmentManagementPanel.tsx', import.meta.url), 'utf8')
  const handlerSource = serviceSource.slice(
    serviceSource.indexOf('export const createAbandonedShipmentWorkerLeaseReleaseHandler'),
    serviceSource.indexOf('export const createAdminShipmentReconciliationHandler'),
  )

  assert.doesNotMatch(handlerSource, /createCustomOrder|shiprocketClient/)
  assert.match(uiSource, /Release abandoned worker lease — shipment remains blocked/)
  assert.doesNotMatch(uiSource, /Retry Anyway/)
})

test('audit failure rolls back the shipment transition atomically', async () => {
  const auditError = new Error('audit insert failed')
  const harness = makeHarness({ auditCreateError: auditError })
  const { forwardedError } = await harness.invoke(decision({
    decision: 'PROVIDER_ABSENCE_CONFIRMED',
  }))

  assert.equal(forwardedError, auditError)
  assert.equal(harness.state.shipment.status, 'RECONCILIATION_REQUIRED')
  assert.equal(harness.state.shipment.submissionState, 'UNKNOWN')
  assert.equal(harness.state.audits.length, 0)
})

test('admin shipment reconciliation route requires super-admin and a concrete store', async () => {
  const routes = await readFile(new URL('../routes/adminRoutes.js', import.meta.url), 'utf8')
  assert.match(routes, /router\.post\(\s*'\/shipments\/:id\/reconciliation',\s*requireSuperAdmin,\s*requireConcreteStore,\s*reconcileAdminShipment,\s*\)/)
})

test('reason and evidence reference are mandatory', async () => {
  const harness = makeHarness()
  const { res } = await harness.invoke(decision({
    decision: 'OUTCOME_UNRESOLVED',
    evidenceReference: ' ',
  }))

  assert.equal(res.statusCode, 400)
  assert.equal(harness.state.audits.length, 0)
})

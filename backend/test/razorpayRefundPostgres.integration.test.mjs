import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'
import { createShipmentProcessor } from '../services/shipmentProcessor.js'

const expectedDatabase = 'haston_shiprocket_feature_test'
const expectedUser = 'haston_shiprocket_test_runner'
const expectedPostgresPort = '55433'
const expectedPostgresVersion = '14.24'
const fixturePrefix = `pg-refund-${randomUUID()}`
const CONCURRENCY_TRANSACTION_MAX_WAIT_MS = 10_000
const CONCURRENCY_TRANSACTION_TIMEOUT_MS = 60_000
const WEBHOOK_QUERY_TRANSACTION_MAX_WAIT_MS = 2_000
const WEBHOOK_QUERY_TRANSACTION_TIMEOUT_MS = 5_000
const WEBHOOK_QUERY_STATEMENT_TIMEOUT_MS = 3_000
const EVENT_CLAIM_TRANSACTION_MAX_WAIT_MS = 2_000
const EVENT_CLAIM_TRANSACTION_TIMEOUT_MS = 5_000
const EVENT_CLAIM_STATEMENT_TIMEOUT_MS = 3_000
const LOCK_POLL_TRANSACTION_MAX_WAIT_MS = 1_000
const LOCK_POLL_TRANSACTION_TIMEOUT_MS = 2_000
const LOCK_POLL_STATEMENT_TIMEOUT_MS = 1_000

const fixtureIds = {
  tenant: [],
  store: [],
  user: [],
  order: [],
  payment: [],
  refund: [],
  shipment: [],
  webhookEvent: [],
}

let prisma
let testStoreId
let testUserId
let createWebhookProcessor
let lockCustomerCheckout
let queueShipment

const ensureLoopbackDatabaseUrl = (connectionString) => {
  let url
  try {
    url = new URL(connectionString)
  } catch {
    throw new Error('TEST_DATABASE_URL must be a valid PostgreSQL connection URL')
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  let username
  try {
    username = decodeURIComponent(url.username)
  } catch {
    username = ''
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol)
    || !['localhost', '127.0.0.1', '::1'].includes(hostname)
    || url.port !== expectedPostgresPort
    || username !== expectedUser
  ) {
    throw new Error('TEST_DATABASE_URL must target the configured isolated PostgreSQL endpoint and user')
  }
}

const makeProcessor = ({ finalizeOrder, prismaClient = prisma, enqueueShipment = queueShipment } = {}) => createWebhookProcessor({
  prismaClient,
  clock: () => new Date('2026-11-25T07:00:00.000Z'),
  lockCheckout: lockCustomerCheckout,
  enqueueShipment,
  finalizeOrder: finalizeOrder || (async () => {
    throw new Error('Unexpected real order finalization in fixture')
  }),
})

const createOrder = async ({ suffix = 'order', totalPrice = 23 } = {}) => {
  const order = await prisma.order.create({
    data: {
      userId: testUserId,
      storeId: testStoreId,
      status: 'PLACED',
      totalPrice,
      currency: 'INR',
      idempotencyKey: `${fixturePrefix}-${suffix}`,
    },
  })
  fixtureIds.order.push(order.id)
  return order
}

const createPayment = async ({
  suffix,
  orderId = null,
  status = 'AUTHORIZED',
  providerOrderId,
  providerPaymentId,
  amount = 23,
}) => {
  const payment = await prisma.payment.create({
    data: {
      orderId,
      userId: testUserId,
      storeId: testStoreId,
      provider: 'RAZORPAY',
      providerOrderId,
      providerPaymentId,
      amount,
      currency: 'INR',
      status,
      idempotencyKey: `${fixturePrefix}-${suffix}-checkout`,
      paymentAttemptKey: `${fixturePrefix}-${suffix}-attempt`,
      checkoutSnapshot: { total: amount, currency: 'INR' },
    },
  })
  fixtureIds.payment.push(payment.id)
  return payment
}

const createShipment = async ({
  orderId,
  status = 'PENDING',
  providerOrderId = null,
  providerShipmentId = null,
  shipmentData = {},
}) => {
  const shipment = await prisma.shipment.create({
    data: {
      orderId,
      status,
      shiprocketOrderId: providerOrderId,
      shiprocketShipmentId: providerShipmentId,
      ...((providerOrderId || providerShipmentId) ? { submissionState: 'CONFIRMED_CREATED' } : {}),
      ...shipmentData,
    },
  })
  fixtureIds.shipment.push(shipment.id)
  return shipment
}

before(async () => {
  const connectionString = process.env.TEST_DATABASE_URL
  if (!connectionString) {
    throw new Error('TEST_DATABASE_URL is required; DATABASE_URL is not used')
  }
  ensureLoopbackDatabaseUrl(connectionString)

  let url
  try {
    url = new URL(connectionString)
  } catch {
    throw new Error('TEST_DATABASE_URL must be a valid PostgreSQL connection URL')
  }
  if (url.pathname.slice(1) !== expectedDatabase) {
    throw new Error('Unexpected test database')
  }

  // The controller module imports lib/prisma.js by default. Assign only the
  // already-validated TEST_DATABASE_URL before dynamically importing it.
  process.env.DATABASE_URL = connectionString

  prisma = new PrismaClient({ adapter: new PrismaPg(connectionString) })

  let identity
  try {
    await prisma.$connect()
    const identities = await prisma.$queryRaw`
      SELECT
        current_database() AS database_name,
        current_user AS database_user,
        current_setting('server_version') AS server_version
    `
    identity = identities[0]
  } catch {
    await prisma.$disconnect()
    throw new Error('Could not verify the PostgreSQL test database identity')
  }

  assert.equal(identity.database_name, expectedDatabase, 'Unexpected test database')
  assert.equal(identity.database_user, expectedUser, 'Unexpected test database user')
  assert.equal(identity.server_version.split(' ')[0], expectedPostgresVersion, 'Unexpected PostgreSQL version')

  const tenant = await prisma.tenant.create({
    data: {
      name: `${fixturePrefix} tenant`,
      slug: `${fixturePrefix}-tenant`,
    },
  })
  fixtureIds.tenant.push(tenant.id)
  const store = await prisma.store.create({
    data: {
      tenantId: tenant.id,
      name: `${fixturePrefix} store`,
      slug: `${fixturePrefix}-store`,
    },
  })
  fixtureIds.store.push(store.id)
  const user = await prisma.user.create({
    data: {
      storeId: store.id,
      email: `${fixturePrefix}@integration.invalid`,
      name: `${fixturePrefix} user`,
      password: 'integration-fixture-not-a-login',
    },
  })
  fixtureIds.user.push(user.id)
  testStoreId = store.id
  testUserId = user.id

  const webhookModule = await import('../controllers/razorpayWebhookController.js')
  const commerceModule = await import('../controllers/customerCommerceController.js')
  const queueModule = await import('../services/shipmentQueue.js')
  createWebhookProcessor = webhookModule.createWebhookProcessor
  lockCustomerCheckout = commerceModule.lockCustomerCheckout
  queueShipment = queueModule.queueShipment
})

after(async () => {
  if (!prisma) return

  try {
    await prisma.$transaction(async (transaction) => {
      if (fixtureIds.payment.length) {
        await transaction.paymentRefund.deleteMany({
          where: {
            OR: [
              { paymentId: { in: fixtureIds.payment } },
              { razorpayRefundId: { startsWith: fixturePrefix } },
            ],
          },
        })
      } else {
        await transaction.paymentRefund.deleteMany({
          where: { razorpayRefundId: { startsWith: fixturePrefix } },
        })
      }
      if (fixtureIds.refund.length) {
        await transaction.paymentRefund.deleteMany({
          where: { id: { in: fixtureIds.refund } },
        })
      }
      if (fixtureIds.webhookEvent.length) {
        await transaction.paymentWebhookEvent.deleteMany({
          where: { id: { in: fixtureIds.webhookEvent } },
        })
      }
      await transaction.paymentWebhookEvent.deleteMany({
        where: { providerEventId: { startsWith: fixturePrefix } },
      })
      if (fixtureIds.shipment.length) {
        await transaction.shipmentTrackingEvent.deleteMany({
          where: { shipmentId: { in: fixtureIds.shipment } },
        })
        await transaction.shipment.deleteMany({
          where: { id: { in: fixtureIds.shipment } },
        })
      }
      if (fixtureIds.payment.length) {
        await transaction.payment.deleteMany({
          where: { id: { in: fixtureIds.payment } },
        })
      }
      if (fixtureIds.order.length) {
        await transaction.orderStatusHistory.deleteMany({
          where: { orderId: { in: fixtureIds.order } },
        })
        await transaction.order.deleteMany({
          where: { id: { in: fixtureIds.order } },
        })
      }
      if (fixtureIds.user.length) {
        await transaction.user.deleteMany({
          where: { id: { in: fixtureIds.user } },
        })
      }
      if (fixtureIds.store.length) {
        await transaction.store.deleteMany({
          where: { id: { in: fixtureIds.store } },
        })
      }
      if (fixtureIds.tenant.length) {
        await transaction.tenant.deleteMany({
          where: { id: { in: fixtureIds.tenant } },
        })
      }
    })
  } catch {
    throw new Error(`Fixture cleanup failed; exact fixture identifiers: ${JSON.stringify(fixtureIds)}`)
  } finally {
    await prisma.$disconnect()
  }
})

const receiveRefund = async (processor, {
  suffix,
  eventType = 'refund.processed',
  refundId,
  providerOrderId,
  providerPaymentId,
  amount,
  paymentAmount,
  captured,
}) => {
  const providerEventId = `${fixturePrefix}-${suffix}-${randomUUID()}`
  await processor.receive({
    providerEventId,
    eventType,
    providerOrderId,
    providerPaymentId,
    refundId,
    refundPaymentId: providerPaymentId,
    refundAmountPaise: amount,
    refundCurrency: 'INR',
    originalPaymentAmountPaise: paymentAmount,
    providerPaymentCaptured: captured,
    refundStatus: eventType === 'refund.processed' ? 'PROCESSED' : 'PENDING',
  })
  const event = await prisma.paymentWebhookEvent.findUnique({
    where: { provider_providerEventId: { provider: 'RAZORPAY', providerEventId } },
  })
  if (event) fixtureIds.webhookEvent.push(event.id)
}

const trackCreatedRefunds = async (paymentId) => {
  const refunds = await prisma.paymentRefund.findMany({
    where: { paymentId },
  })
  for (const refund of refunds) {
    if (!fixtureIds.refund.includes(refund.id)) fixtureIds.refund.push(refund.id)
  }
}

const createShipmentProcessorFixture = (payment, order, shiprocketClient) => {
  const processorOrder = {
    id: order.id,
    userId: testUserId,
    storeId: testStoreId,
    idempotencyKey: `${fixturePrefix}-shipment-${order.id}`,
    createdAt: new Date('2026-11-25T06:00:00.000Z'),
    totalPrice: payment.amount,
    currency: payment.currency,
    subtotalBeforeDiscount: 25,
    discountAmount: 2.5,
    shippingCost: 0.5,
    shippingAddress: JSON.stringify({
      name: 'Test Recipient',
      line1: '1 Test Street',
      city: 'Mumbai',
      state: 'Maharashtra',
      postalCode: '400001',
      country: 'India',
      phone: '+91 9876543210',
      email: 'recipient@example.test',
    }),
    billingAddress: null,
    user: { email: 'recipient@example.test' },
    items: [
      { quantity: 2, price: 10, product: { name: 'Test Product', sku: 'TEST-1' }, variant: null },
      { quantity: 1, price: 5, product: { name: 'Another Product', sku: 'TEST-2' }, variant: null },
    ],
    payments: [{
      ...payment,
      refunds: [],
    }],
  }
  const shipmentDelegate = new Proxy(prisma.shipment, {
    get(target, property) {
      if (property === 'findUnique') {
        return async (args) => {
          if (!args.include?.order) return target.findUnique(args)
          const shipment = await target.findUnique({ where: args.where })
          return shipment ? { ...shipment, order: processorOrder } : null
        }
      }
      const method = Reflect.get(target, property, target)
      return typeof method === 'function' ? method.bind(target) : method
    },
  })
  const processorPrisma = new Proxy(prisma, {
    get(target, property) {
      if (property === 'shipment') return shipmentDelegate
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return createShipmentProcessor({
    prismaClient: processorPrisma,
    shiprocketClient,
    env: { SHIPROCKET_PICKUP_LOCATION: 'Test Pickup' },
  })
}

const createShipmentSubmissionFixture = async (suffix, {
  shipmentStatus = 'PENDING',
  submissionState,
  processingLeaseToken = null,
} = {}) => {
  const order = await createOrder({ suffix })
  const providerOrderId = `${fixturePrefix}-${suffix}-razorpay-order`
  const providerPaymentId = `${fixturePrefix}-${suffix}-razorpay-payment`
  const payment = await createPayment({
    suffix,
    orderId: order.id,
    status: 'CAPTURED',
    providerOrderId,
    providerPaymentId,
  })
  const shipment = await createShipment({
    orderId: order.id,
    status: shipmentStatus,
    shipmentData: {
      submissionState,
      processingLeaseToken,
      processingStartedAt: processingLeaseToken ? new Date('2026-11-25T06:30:00.000Z') : null,
      attemptCount: processingLeaseToken ? 1 : 0,
      packageWeightKg: '1.250',
      packageLengthCm: '10.25',
      packageBreadthCm: '8.50',
      packageHeightCm: '3.00',
      packageConfirmedAt: new Date('2026-11-25T06:00:00.000Z'),
      packageConfirmedById: testUserId,
    },
  })
  return {
    order,
    payment,
    shipment,
    providerOrderId,
    providerPaymentId,
  }
}

const createDeferred = () => {
  let resolve
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

const setLocalStatementTimeout = async (transaction, timeoutMs) => {
  await transaction.$queryRaw`
    SELECT set_config('statement_timeout', ${`${timeoutMs}ms`}, true)
  `
}

const withDeadline = async (promise, description, timeoutMs = 10_000) => {
  let timeout
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timeout)
  }
}

const makeLockCoordinatedPrismaClient = ({ secondEventId, markSecondStage, recordSecondError }) => {
  const firstLockAcquired = createDeferred()
  const secondLockAttempted = createDeferred()
  const releaseFirstTransaction = createDeferred()
  let transactionCount = 0
  let firstBackendPid
  let secondBackendPid

  const runBoundedQuery = (modelName, methodName, args, {
    maxWait = WEBHOOK_QUERY_TRANSACTION_MAX_WAIT_MS,
    timeout = WEBHOOK_QUERY_TRANSACTION_TIMEOUT_MS,
    statementTimeout = WEBHOOK_QUERY_STATEMENT_TIMEOUT_MS,
  } = {}) => prisma.$transaction(async (transaction) => {
    await setLocalStatementTimeout(transaction, statementTimeout)
    const delegate = transaction[modelName]
    return Reflect.apply(Reflect.get(delegate, methodName, delegate), delegate, args)
  }, { maxWait, timeout })

  const instrumentRootDelegate = (delegate, modelName) => new Proxy(delegate, {
    get(delegateTarget, delegateProperty) {
      const method = Reflect.get(delegateTarget, delegateProperty, delegateTarget)
      if (typeof delegateProperty !== 'string' || typeof method !== 'function') return method
      return async (...args) => {
        const [query] = args
        const isSecondEventClaim = modelName === 'paymentWebhookEvent'
          && delegateProperty === 'updateMany'
          && query?.where?.providerEventId === secondEventId
          && query?.data?.status === 'PROCESSING'
          && Array.isArray(query?.where?.OR)
        if (!isSecondEventClaim) return runBoundedQuery(modelName, delegateProperty, args)
        try {
          const result = await runBoundedQuery(modelName, delegateProperty, args, {
            maxWait: EVENT_CLAIM_TRANSACTION_MAX_WAIT_MS,
            timeout: EVENT_CLAIM_TRANSACTION_TIMEOUT_MS,
            statementTimeout: EVENT_CLAIM_STATEMENT_TIMEOUT_MS,
          })
          markSecondStage(`webhook event claim completed (claimed=${result.count === 1}, count=${result.count})`)
          return result
        } catch (error) {
          recordSecondError(error)
          markSecondStage('webhook event claim failed')
          throw error
        }
      }
    },
  })

  const instrumentTransaction = (transaction, transactionNumber) => {
    const rawQuery = transaction.$queryRaw.bind(transaction)
    return new Proxy(transaction, {
      get(target, property) {
        if (property !== '$queryRaw') return Reflect.get(target, property, target)
        return (...args) => {
          const queryText = Array.isArray(args[0]) ? args[0].join(' ') : ''
          const isPaymentRowLock = /FROM\s+"Payment"\s+WHERE[\s\S]*FOR UPDATE/i.test(queryText)
          if (!isPaymentRowLock) return Reflect.apply(rawQuery, target, args)
          if (transactionNumber === 1) {
            return (async () => {
              const result = await Reflect.apply(rawQuery, target, args)
              firstLockAcquired.resolve()
              await releaseFirstTransaction.promise
              return result
            })()
          }
          if (transactionNumber === 2) {
            markSecondStage('Payment FOR UPDATE query intercepted')
            secondLockAttempted.resolve()
            return Reflect.apply(rawQuery, target, args)
          }
          return Reflect.apply(rawQuery, target, args)
        }
      },
    })
  }

  const client = new Proxy(prisma, {
    get(target, property) {
      if (property === 'paymentWebhookEvent' || property === 'payment') {
        return instrumentRootDelegate(Reflect.get(target, property, target), property)
      }
      if (property !== '$transaction') return Reflect.get(target, property, target)
      return (callback, options) => Reflect.apply(target.$transaction, target, [
        async (transaction) => {
          transactionCount += 1
          const transactionNumber = transactionCount
          if (transactionNumber === 2) markSecondStage('interactive transaction callback entered')
          await setLocalStatementTimeout(transaction, CONCURRENCY_TRANSACTION_TIMEOUT_MS)
          const pidRows = await transaction.$queryRaw`SELECT pg_backend_pid() AS pid`
          const pid = Number(pidRows[0]?.pid)
          if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Could not identify webhook transaction backend')
          if (transactionNumber === 1) firstBackendPid = pid
          if (transactionNumber === 2) {
            secondBackendPid = pid
            markSecondStage(`transaction backend PID obtained (${pid})`)
          }
          return callback(instrumentTransaction(transaction, transactionNumber))
        },
        {
          ...options,
          maxWait: CONCURRENCY_TRANSACTION_MAX_WAIT_MS,
          timeout: CONCURRENCY_TRANSACTION_TIMEOUT_MS,
        },
      ])
    },
  })

  return {
    client,
    firstLockAcquired: firstLockAcquired.promise,
    secondLockAttempted: secondLockAttempted.promise,
    releaseFirstTransaction: releaseFirstTransaction.resolve,
    getBackendPids: () => ({ firstBackendPid, secondBackendPid }),
    getTransactionCount: () => transactionCount,
  }
}

const waitForDatabaseLockBlock = async (waiterPid, blockerPid, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now()
    if (remainingMs < 2) break
    const maxWaitMs = Math.min(
      LOCK_POLL_TRANSACTION_MAX_WAIT_MS,
      Math.max(1, Math.floor(remainingMs / 3)),
    )
    const transactionTimeoutMs = Math.min(
      LOCK_POLL_TRANSACTION_TIMEOUT_MS,
      remainingMs - maxWaitMs,
    )
    const statementTimeoutMs = Math.min(
      LOCK_POLL_STATEMENT_TIMEOUT_MS,
      transactionTimeoutMs,
    )
    const rows = await prisma.$transaction(async (transaction) => {
      await setLocalStatementTimeout(transaction, statementTimeoutMs)
      return transaction.$queryRaw`
        SELECT pg_blocking_pids(${waiterPid}) AS blocker_pids
      `
    }, {
      maxWait: maxWaitMs,
      timeout: transactionTimeoutMs,
    })
    const blockerPids = rows[0]?.blocker_pids?.map(Number) ?? []
    if (blockerPids.includes(blockerPid)) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`PostgreSQL did not report backend ${waiterPid} blocked by ${blockerPid}`)
}

const runWithSerializationRetry = async (processor, payload) => {
  const retryDiagnostics = []
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const result = await processor.receive(payload)
      assert.ok(
        result.processed === true || result.rejected === true,
        `Webhook ${payload.providerEventId} was neither processed nor terminally rejected`,
      )
      return result
    } catch (error) {
      let eventStatus
      let eventStatusError
      try {
        const event = await prisma.paymentWebhookEvent.findUnique({
          where: {
            provider_providerEventId: {
              provider: 'RAZORPAY',
              providerEventId: payload.providerEventId,
            },
          },
          select: { status: true },
        })
        eventStatus = event?.status ?? null
      } catch (statusError) {
        eventStatusError = {
          name: statusError?.name,
          code: statusError?.code,
          metaCode: statusError?.meta?.code,
          message: statusError?.message || String(statusError),
        }
      }
      retryDiagnostics.push({
        attempt: attempt + 1,
        error: {
          name: error?.name,
          code: error?.code,
          metaCode: error?.meta?.code,
          message: error?.message || String(error),
        },
        eventStatus,
        eventStatusError,
      })
      const isSerializationError = error?.code === 'P2034'
        || (error?.code === 'P2010' && (
          error?.meta?.code === '40001'
          || error?.meta?.driverAdapterError?.cause?.originalCode === '40001'
        ))
      if (!isSerializationError || attempt === 2) {
        console.error(
          `Webhook ${payload.providerEventId} retry diagnostics: ${JSON.stringify(retryDiagnostics)}`,
        )
        throw error
      }
    }
  }
  throw new Error(`Webhook ${payload.providerEventId} exceeded serialization retry limit`)
}

const runLockOrderedPair = async (firstPayload, secondPayload, { finalizeOrder, paymentId } = {}) => {
  let secondLastCompletedStage = 'second webhook operation not started'
  const secondStageHistory = []
  let secondOperationError
  const markSecondStage = (stage) => {
    secondLastCompletedStage = stage
    secondStageHistory.push(stage)
  }
  const recordSecondError = (error) => {
    secondOperationError = error
  }
  const errorSummary = (error) => {
    if (!error) return 'none'
    const code = error.code ? ` (${error.code})` : ''
    return `${error.message || String(error)}${code}`
  }
  const diagnostics = () => [
    `second webhook last completed stage: ${secondLastCompletedStage}`,
    `stages: ${secondStageHistory.join(' -> ') || 'none'}`,
    `operation error: ${errorSummary(secondOperationError)}`,
  ].join('; ')
  const diagnosticError = (message, cause) => new Error(`${message}; ${diagnostics()}`, { cause })

  const coordination = makeLockCoordinatedPrismaClient({
    secondEventId: secondPayload.providerEventId,
    markSecondStage,
    recordSecondError,
  })
  const coordinatedProcessor = makeProcessor({
    prismaClient: coordination.client,
    finalizeOrder,
    enqueueShipment: trackedShipmentEnqueue,
  })
  const settled = (promise) => promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  )

  assert.ok(Number.isSafeInteger(paymentId) && paymentId > 0, 'Expected a fixture Payment ID')
  const secondEvent = await prisma.paymentWebhookEvent.create({
    data: {
      provider: 'RAZORPAY',
      providerEventId: secondPayload.providerEventId,
      eventType: secondPayload.eventType,
      paymentId,
      status: 'RECEIVED',
      receivedAt: new Date('2026-11-25T07:00:00.000Z'),
    },
  })
  fixtureIds.webhookEvent.push(secondEvent.id)

  let firstResult
  let secondResult
  const firstOperation = settled(runWithSerializationRetry(coordinatedProcessor, firstPayload))
  let secondOperation
  let lockPollingOperation
  let failure
  try {
    await withDeadline(coordination.firstLockAcquired, 'first Payment row lock')
    markSecondStage('second webhook operation started')
    secondOperation = settled(runWithSerializationRetry(coordinatedProcessor, secondPayload).then(
      (result) => {
        markSecondStage('webhook operation completed')
        return result
      },
      (error) => {
        recordSecondError(error)
        markSecondStage('webhook operation failed')
        throw error
      },
    ))
    let secondLockProgress
    try {
      secondLockProgress = await withDeadline(
        Promise.race([
          coordination.secondLockAttempted.then(() => ({ lockAttempted: true })),
          secondOperation.then((result) => ({ operationResult: result })),
        ]),
        'second Payment row-lock attempt or webhook operation to settle',
      )
    } catch (error) {
      throw error
    }
    if ('operationResult' in secondLockProgress) {
      throw new Error(
        secondLockProgress.operationResult.error
          ? 'Second webhook operation failed before Payment row-lock attempt'
          : `Second webhook operation completed before Payment row-lock attempt: ${JSON.stringify(secondLockProgress.operationResult.value)}`,
      )
    }

    const { firstBackendPid, secondBackendPid } = coordination.getBackendPids()
    assert.ok(firstBackendPid && secondBackendPid && firstBackendPid !== secondBackendPid)
    let lockWaitProgress
    lockPollingOperation = waitForDatabaseLockBlock(secondBackendPid, firstBackendPid).then(() => {
      markSecondStage('PostgreSQL blocker confirmed by pg_blocking_pids')
      return { databaseBlocked: true }
    })
    try {
      lockWaitProgress = await Promise.race([
        lockPollingOperation,
        secondOperation.then((result) => ({ operationResult: result })),
      ])
    } catch (error) {
      throw error
    }
    if ('operationResult' in lockWaitProgress) {
      throw new Error(
        lockWaitProgress.operationResult.error
          ? 'Second webhook operation failed before PostgreSQL reported lock contention'
          : `Second webhook operation completed before PostgreSQL reported lock contention: ${JSON.stringify(lockWaitProgress.operationResult.value)}`,
      )
    }

    coordination.releaseFirstTransaction()
    const results = await withDeadline(
      Promise.all([firstOperation, secondOperation]),
      'both webhook operations to finish',
    )
    firstResult = results[0]
    secondResult = results[1]
  } catch (error) {
    failure = error
  } finally {
    coordination.releaseFirstTransaction()
    await Promise.all([
      firstOperation,
      secondOperation,
      lockPollingOperation,
    ].filter(Boolean).map((operation) => operation.then(
      () => undefined,
      () => undefined,
    )))
  }

  if (failure) throw diagnosticError(failure.message, failure)
  if (!firstResult) firstResult = await firstOperation
  if (!secondResult && secondOperation) secondResult = await secondOperation
  assert.ok(coordination.getTransactionCount() >= 2, 'Expected both webhook transactions to start')
  return [firstResult, secondResult]
}

const makeCaptureDetails = (suffix, providerOrderId, providerPaymentId) => ({
  providerEventId: `${fixturePrefix}-${suffix}-capture-event`,
  eventType: 'payment.captured',
  providerOrderId,
  providerPaymentId,
  amount: 2300,
  currency: 'INR',
})

const makeFullRefundDetails = (suffix, providerOrderId, providerPaymentId, refundId = `${fixturePrefix}-${suffix}-refund`) => ({
  providerEventId: `${fixturePrefix}-${suffix}-refund-event`,
  eventType: 'refund.processed',
  providerOrderId,
  providerPaymentId,
  refundId,
  refundPaymentId: providerPaymentId,
  refundAmountPaise: 2300,
  refundCurrency: 'INR',
  originalPaymentAmountPaise: 2300,
  providerPaymentCaptured: true,
  refundStatus: 'PROCESSED',
})

const createOrderFinalizer = async (transaction, _request, { idempotencyKey }) => {
  const order = await transaction.order.create({
    data: {
      userId: testUserId,
      storeId: testStoreId,
      status: 'PLACED',
      totalPrice: 23,
      currency: 'INR',
      idempotencyKey,
    },
  })
  fixtureIds.order.push(order.id)
  return { order, created: true }
}

const trackedShipmentEnqueue = async (transaction, orderId) => {
  const shipment = await queueShipment(transaction, orderId)
  if (shipment?.id && !fixtureIds.shipment.includes(shipment.id)) fixtureIds.shipment.push(shipment.id)
  return shipment
}

const assertConcurrencyState = async ({
  paymentId,
  eventIds,
  expectedPaymentStatus,
  expectedEventStatuses,
  expectedOrderCount,
  expectedShipmentCount,
  expectedShipmentStatus,
  expectedProcessedRefundTotal,
  expectedRefundCount,
  orderIdempotencyKey,
  expectedEventRejectionReasons,
}) => {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } })
  const refunds = await prisma.paymentRefund.findMany({
    where: { paymentId },
    orderBy: { id: 'asc' },
  })
  const events = await prisma.paymentWebhookEvent.findMany({
    where: { providerEventId: { in: eventIds } },
    orderBy: { providerEventId: 'asc' },
  })
  const orderWhere = { idempotencyKey: orderIdempotencyKey }
  const orders = await prisma.order.findMany({ where: orderWhere, select: { id: true } })
  const shipments = await prisma.shipment.findMany({
    where: { order: { is: orderWhere } },
    select: { id: true, status: true },
  })
  for (const shipment of shipments) {
    if (!fixtureIds.shipment.includes(shipment.id)) fixtureIds.shipment.push(shipment.id)
  }

  assert.equal(payment.status, expectedPaymentStatus)
  assert.equal(refunds.length, expectedRefundCount)
  assert.equal(refunds.reduce((total, refund) => total + (refund.status === 'PROCESSED' ? refund.amountPaise : 0), 0), expectedProcessedRefundTotal)
  assert.equal(events.length, eventIds.length)
  assert.deepEqual(
    Object.fromEntries(events.map((event) => [event.providerEventId, event.status])),
    expectedEventStatuses,
  )
  if (expectedEventRejectionReasons) {
    assert.deepEqual(
      Object.fromEntries(events.map((event) => [event.providerEventId, event.rejectionReason ?? null])),
      expectedEventRejectionReasons,
    )
  }
  assert.equal(orders.length, expectedOrderCount)
  assert.equal(shipments.length, expectedShipmentCount)
  for (const shipment of shipments) assert.equal(shipment.status, expectedShipmentStatus)
  if (expectedPaymentStatus === 'REFUNDED') {
    assert.equal(payment.status === 'CAPTURED', false)
    assert.equal(shipments.some((shipment) => ['PENDING', 'RETRY_SCHEDULED'].includes(shipment.status)), false)
  }
  return { payment, refunds, events, orders, shipments }
}

const assertRefundedShipmentNotShippable = (payment, shipments) => {
  assert.equal(payment.status, 'REFUNDED')
  assert.equal(shipments.some((shipment) => ['PENDING', 'RETRY_SCHEDULED'].includes(shipment.status)), false)
}

test('capture locks Payment before a full refund waits and reconciles fulfillment', async () => {
  const suffix = 'concurrent-capture-first'
  const providerOrderId = `${fixturePrefix}-${suffix}-order`
  const providerPaymentId = `${fixturePrefix}-${suffix}-payment`
  const capture = makeCaptureDetails(suffix, providerOrderId, providerPaymentId)
  const refund = makeFullRefundDetails(suffix, providerOrderId, providerPaymentId)
  const payment = await createPayment({
    suffix,
    status: 'AUTHORIZED',
    providerOrderId,
    providerPaymentId,
  })

  const [captureResult, refundResult] = await runLockOrderedPair(capture, refund, {
    finalizeOrder: createOrderFinalizer,
    paymentId: payment.id,
  })
  assert.equal(captureResult.error, undefined)
  assert.equal(refundResult.error, undefined)

  const state = await assertConcurrencyState({
    paymentId: payment.id,
    eventIds: [capture.providerEventId, refund.providerEventId],
    expectedPaymentStatus: 'REFUNDED',
    expectedEventStatuses: {
      [capture.providerEventId]: 'PROCESSED',
      [refund.providerEventId]: 'PROCESSED',
    },
    expectedOrderCount: 1,
    expectedShipmentCount: 1,
    expectedShipmentStatus: 'RECONCILIATION_REQUIRED',
    expectedProcessedRefundTotal: 2300,
    expectedRefundCount: 1,
    orderIdempotencyKey: `${fixturePrefix}-${suffix}-checkout`,
  })
  assertRefundedShipmentNotShippable(state.payment, state.shipments)
})

test('a full refund locks Payment before capture waits and rejects capture', async () => {
  const suffix = 'concurrent-refund-first'
  const providerOrderId = `${fixturePrefix}-${suffix}-order`
  const providerPaymentId = `${fixturePrefix}-${suffix}-payment`
  const refund = makeFullRefundDetails(suffix, providerOrderId, providerPaymentId)
  const capture = makeCaptureDetails(suffix, providerOrderId, providerPaymentId)
  const payment = await createPayment({
    suffix,
    status: 'AUTHORIZED',
    providerOrderId,
    providerPaymentId,
  })

  const [refundResult, captureResult] = await runLockOrderedPair(refund, capture, { paymentId: payment.id })
  assert.equal(refundResult.error, undefined)
  assert.equal(captureResult.error, undefined)
  assert.equal(captureResult.value?.rejected, true)
  assert.equal(captureResult.value?.rejectionReason, 'FULL_REFUND_PRECEDED_CAPTURE')

  const state = await assertConcurrencyState({
    paymentId: payment.id,
    eventIds: [refund.providerEventId, capture.providerEventId],
    expectedPaymentStatus: 'REFUNDED',
    expectedEventStatuses: {
      [capture.providerEventId]: 'REJECTED',
      [refund.providerEventId]: 'PROCESSED',
    },
    expectedEventRejectionReasons: {
      [capture.providerEventId]: 'FULL_REFUND_PRECEDED_CAPTURE',
      [refund.providerEventId]: null,
    },
    expectedOrderCount: 0,
    expectedShipmentCount: 0,
    expectedShipmentStatus: undefined,
    expectedProcessedRefundTotal: 2300,
    expectedRefundCount: 1,
    orderIdempotencyKey: `${fixturePrefix}-${suffix}-checkout`,
  })
  assertRefundedShipmentNotShippable(state.payment, state.shipments)
})

test('overlapping duplicate full-refund events create one refund and reconcile one shipment', async () => {
  const suffix = 'concurrent-duplicate-refund'
  const providerOrderId = `${fixturePrefix}-${suffix}-order`
  const providerPaymentId = `${fixturePrefix}-${suffix}-payment`
  const refundId = `${fixturePrefix}-${suffix}-refund`
  const firstRefund = makeFullRefundDetails(suffix, providerOrderId, providerPaymentId, refundId)
  const secondRefund = {
    ...makeFullRefundDetails(suffix, providerOrderId, providerPaymentId, refundId),
    providerEventId: `${fixturePrefix}-${suffix}-duplicate-event`,
  }
  const orderSuffix = `${suffix}-checkout`
  const orderIdempotencyKey = `${fixturePrefix}-${orderSuffix}`
  const order = await createOrder({ suffix: orderSuffix })
  const payment = await createPayment({
    suffix,
    orderId: order.id,
    status: 'CAPTURED',
    providerOrderId,
    providerPaymentId,
  })
  const shipment = await createShipment({ orderId: order.id })
  const [firstResult, secondResult] = await runLockOrderedPair(firstRefund, secondRefund, { paymentId: payment.id })
  assert.equal(firstResult.error, undefined)
  assert.equal(secondResult.error, undefined)

  const state = await assertConcurrencyState({
    paymentId: payment.id,
    eventIds: [firstRefund.providerEventId, secondRefund.providerEventId],
    expectedPaymentStatus: 'REFUNDED',
    expectedEventStatuses: {
      [firstRefund.providerEventId]: 'PROCESSED',
      [secondRefund.providerEventId]: 'PROCESSED',
    },
    expectedOrderCount: 1,
    expectedShipmentCount: 1,
    expectedShipmentStatus: 'RECONCILIATION_REQUIRED',
    expectedProcessedRefundTotal: 2300,
    expectedRefundCount: 1,
    orderIdempotencyKey,
  })
  assert.equal(state.shipments[0].id, shipment.id)
  assertRefundedShipmentNotShippable(state.payment, state.shipments)
})

test('normal full refund against AUTHORIZED prevents delayed capture and shipment creation', async () => {
  const suffix = 'normal-full'
  const providerOrderId = `${fixturePrefix}-${suffix}-order`
  const providerPaymentId = `${fixturePrefix}-${suffix}-payment`
  const orderIdempotencyKey = `${fixturePrefix}-${suffix}-checkout`
  let finalizerCalls = 0
  const payment = await createPayment({
    suffix,
    status: 'AUTHORIZED',
    providerOrderId,
    providerPaymentId,
  })
  const processor = makeProcessor({
    finalizeOrder: async () => {
      finalizerCalls += 1
      return { order: null, created: false }
    },
  })

  await receiveRefund(processor, {
    suffix,
    refundId: `${fixturePrefix}-${suffix}-refund`,
    providerOrderId,
    providerPaymentId,
    amount: 2300,
    paymentAmount: 2300,
    captured: true,
  })
  await trackCreatedRefunds(payment.id)

  const refunded = await prisma.payment.findUnique({ where: { id: payment.id } })
  assert.equal(refunded.status, 'REFUNDED')

  const captureEventId = `${fixturePrefix}-${suffix}-delayed-capture`
  const captureResult = await processor.receive({
    providerEventId: captureEventId,
    eventType: 'payment.captured',
    providerOrderId,
    providerPaymentId,
    amount: 2300,
    currency: 'INR',
  })

  assert.equal(captureResult.processed, false)
  assert.equal(captureResult.rejected, true)
  assert.equal(captureResult.rejectionReason, 'FULL_REFUND_PRECEDED_CAPTURE')
  const captureEvent = await prisma.paymentWebhookEvent.findUnique({
    where: {
      provider_providerEventId: {
        provider: 'RAZORPAY',
        providerEventId: captureEventId,
      },
    },
  })
  assert.equal(captureEvent.status, 'REJECTED')
  assert.equal(captureEvent.rejectionReason, 'FULL_REFUND_PRECEDED_CAPTURE')
  assert.equal((await prisma.payment.findUnique({ where: { id: payment.id } })).status, 'REFUNDED')
  const refunds = await prisma.paymentRefund.findMany({ where: { paymentId: payment.id } })
  assert.equal(refunds.length, 1)
  assert.equal(refunds[0].status, 'PROCESSED')
  assert.equal(refunds[0].amountPaise, 2300)

  assert.equal(finalizerCalls, 0)
  assert.equal(await prisma.order.count({
    where: { idempotencyKey: orderIdempotencyKey },
  }), 0)
  const fixtureShipmentCount = await prisma.shipment.count({
    where: { order: { is: { idempotencyKey: orderIdempotencyKey } } },
  })
  assert.equal(fixtureShipmentCount, 0)
})

test('partial refund followed by capture reconciles shipment', async () => {
  const suffix = 'partial-capture'
  const order = await createOrder({ suffix, totalPrice: 23 })
  const providerOrderId = `${fixturePrefix}-${suffix}-order`
  const providerPaymentId = `${fixturePrefix}-${suffix}-payment`
  const payment = await createPayment({
    suffix,
    orderId: order.id,
    status: 'CAPTURED',
    providerOrderId,
    providerPaymentId,
  })
  const shipment = await createShipment({ orderId: order.id })
  const processor = makeProcessor()

  await receiveRefund(processor, {
    suffix,
    refundId: `${fixturePrefix}-${suffix}-refund`,
    providerOrderId,
    providerPaymentId,
    amount: 500,
    paymentAmount: 2300,
    captured: true,
  })
  await trackCreatedRefunds(payment.id)

  await processor.receive({
    providerEventId: `${fixturePrefix}-${suffix}-capture`,
    eventType: 'payment.captured',
    providerOrderId,
    providerPaymentId,
    amount: 2300,
    currency: 'INR',
  })

  const savedPayment = await prisma.payment.findUnique({ where: { id: payment.id } })
  const savedShipment = await prisma.shipment.findUnique({ where: { id: shipment.id } })
  assert.equal(savedPayment.status, 'CAPTURED')
  assert.equal(savedShipment.status, 'RECONCILIATION_REQUIRED')
})

test('automatic uncaptured refund followed by delayed capture remains refunded', async () => {
  const suffix = 'automatic'
  const providerOrderId = `${fixturePrefix}-${suffix}-order`
  const providerPaymentId = `${fixturePrefix}-${suffix}-payment`
  const orderIdempotencyKey = `${fixturePrefix}-${suffix}-checkout`
  const payment = await createPayment({
    suffix,
    status: 'AUTHORIZED',
    providerOrderId,
    providerPaymentId,
  })
  const processor = makeProcessor()

  await receiveRefund(processor, {
    suffix,
    refundId: `${fixturePrefix}-${suffix}-refund`,
    providerOrderId,
    providerPaymentId,
    amount: 2300,
    paymentAmount: 2300,
    captured: false,
  })
  await trackCreatedRefunds(payment.id)

  assert.equal((await prisma.payment.findUnique({ where: { id: payment.id } })).status, 'REFUNDED')

  const captureEventId = `${fixturePrefix}-${suffix}-delayed-capture`
  const captureResult = await processor.receive({
    providerEventId: captureEventId,
    eventType: 'payment.captured',
    providerOrderId,
    providerPaymentId,
    amount: 2300,
    currency: 'INR',
  })

  assert.equal(captureResult.processed, false)
  assert.equal(captureResult.rejected, true)
  assert.equal(captureResult.rejectionReason, 'FULL_REFUND_PRECEDED_CAPTURE')
  const captureEvent = await prisma.paymentWebhookEvent.findUnique({
    where: {
      provider_providerEventId: {
        provider: 'RAZORPAY',
        providerEventId: captureEventId,
      },
    },
  })
  assert.equal(captureEvent.status, 'REJECTED')
  assert.equal(captureEvent.rejectionReason, 'FULL_REFUND_PRECEDED_CAPTURE')
  assert.equal((await prisma.payment.findUnique({ where: { id: payment.id } })).status, 'REFUNDED')
  const refunds = await prisma.paymentRefund.findMany({ where: { paymentId: payment.id } })
  assert.equal(refunds.length, 1)
  assert.equal(refunds[0].status, 'PROCESSED')
  assert.equal(refunds[0].amountPaise, 2300)
  assert.equal(await prisma.order.count({
    where: { idempotencyKey: orderIdempotencyKey },
  }), 0)
  assert.equal(await prisma.shipment.count({
    where: { order: { is: { idempotencyKey: orderIdempotencyKey } } },
  }), 0)
})

test('duplicate full-refund events retry serialization conflicts and remain monotonic', async () => {
  const suffix = 'duplicate'
  const order = await createOrder({ suffix })
  const providerOrderId = `${fixturePrefix}-${suffix}-order`
  const providerPaymentId = `${fixturePrefix}-${suffix}-payment`
  const payment = await createPayment({
    suffix,
    orderId: order.id,
    status: 'CAPTURED',
    providerOrderId,
    providerPaymentId,
  })
  const shipment = await createShipment({ orderId: order.id })
  const firstRefund = makeFullRefundDetails(suffix, providerOrderId, providerPaymentId)
  const secondRefund = {
    ...firstRefund,
    providerEventId: `${fixturePrefix}-${suffix}-duplicate-event`,
  }

  const [firstResult, secondResult] = await runLockOrderedPair(firstRefund, secondRefund, { paymentId: payment.id })
  assert.equal(firstResult.error, undefined)
  assert.equal(secondResult.error, undefined)

  const state = await assertConcurrencyState({
    paymentId: payment.id,
    eventIds: [firstRefund.providerEventId, secondRefund.providerEventId],
    expectedPaymentStatus: 'REFUNDED',
    expectedEventStatuses: {
      [firstRefund.providerEventId]: 'PROCESSED',
      [secondRefund.providerEventId]: 'PROCESSED',
    },
    expectedOrderCount: 1,
    expectedShipmentCount: 1,
    expectedShipmentStatus: 'RECONCILIATION_REQUIRED',
    expectedProcessedRefundTotal: 2300,
    expectedRefundCount: 1,
    orderIdempotencyKey: `${fixturePrefix}-${suffix}`,
  })
  assert.equal(state.shipments[0].id, shipment.id)
  assertRefundedShipmentNotShippable(state.payment, state.shipments)
})

test('exact duplicate provider webhook event ID is processed once', async () => {
  const suffix = 'duplicate-event-replay'
  const order = await createOrder({ suffix })
  const providerOrderId = `${fixturePrefix}-${suffix}-order`
  const providerPaymentId = `${fixturePrefix}-${suffix}-payment`
  const payment = await createPayment({
    suffix,
    orderId: order.id,
    status: 'CAPTURED',
    providerOrderId,
    providerPaymentId,
  })
  await createShipment({ orderId: order.id })
  const processor = makeProcessor()
  const providerEventId = `${fixturePrefix}-${suffix}-event`
  const refundId = `${fixturePrefix}-${suffix}-refund`
  const refundDetails = {
    providerEventId,
    eventType: 'refund.processed',
    providerOrderId,
    providerPaymentId,
    refundId,
    refundPaymentId: providerPaymentId,
    refundAmountPaise: 500,
    refundCurrency: 'INR',
    originalPaymentAmountPaise: 2300,
    providerPaymentCaptured: true,
    refundStatus: 'PROCESSED',
  }

  await processor.receive(refundDetails)
  const firstEvent = await prisma.paymentWebhookEvent.findUnique({
    where: { provider_providerEventId: { provider: 'RAZORPAY', providerEventId } },
  })
  if (firstEvent) fixtureIds.webhookEvent.push(firstEvent.id)

  await processor.receive(refundDetails)
  await trackCreatedRefunds(payment.id)

  const events = await prisma.paymentWebhookEvent.findMany({
    where: {
      provider: 'RAZORPAY',
      providerEventId,
    },
  })
  const refunds = await prisma.paymentRefund.findMany({
    where: { paymentId: payment.id },
  })
  assert.equal(events.length, 1)
  assert.equal(events[0].status, 'PROCESSED')
  assert.equal(refunds.length, 1)
  assert.equal(refunds[0].status, 'PROCESSED')
})

test('refund reconciles an existing CREATED shipment and preserves provider identifiers', async () => {
  const suffix = 'created-shipment'
  const order = await createOrder({ suffix })
  const providerOrderId = `${fixturePrefix}-${suffix}-order`
  const providerPaymentId = `${fixturePrefix}-${suffix}-payment`
  const shiprocketOrderId = `${fixturePrefix}-${suffix}-shiprocket-order`
  const shiprocketShipmentId = `${fixturePrefix}-${suffix}-shiprocket-shipment`
  const payment = await createPayment({
    suffix,
    orderId: order.id,
    status: 'CAPTURED',
    providerOrderId,
    providerPaymentId,
  })
  const shipment = await createShipment({
    orderId: order.id,
    status: 'CREATED',
    providerOrderId: shiprocketOrderId,
    providerShipmentId: shiprocketShipmentId,
  })
  const processor = makeProcessor()

  await receiveRefund(processor, {
    suffix,
    refundId: `${fixturePrefix}-${suffix}-refund`,
    providerOrderId,
    providerPaymentId,
    amount: 500,
    paymentAmount: 2300,
    captured: true,
  })
  await trackCreatedRefunds(payment.id)

  const savedShipment = await prisma.shipment.findUnique({ where: { id: shipment.id } })
  assert.equal(savedShipment.status, 'RECONCILIATION_REQUIRED')
  assert.equal(savedShipment.shiprocketOrderId, shiprocketOrderId)
  assert.equal(savedShipment.shiprocketShipmentId, shiprocketShipmentId)
})

test('refund committed before shipment authorization prevents Shiprocket submission', async () => {
  const suffix = 'shipment-refund-first'
  const fixture = await createShipmentSubmissionFixture(suffix)
  let providerCalls = 0
  const processor = createShipmentProcessorFixture(fixture.payment, fixture.order, {
    createCustomOrder: async () => {
      providerCalls += 1
      return { order_id: 'unexpected', shipment_id: 'unexpected' }
    },
  })
  const webhookProcessor = makeProcessor()

  await receiveRefund(webhookProcessor, {
    suffix,
    eventType: 'refund.created',
    refundId: `${fixturePrefix}-${suffix}-refund`,
    providerOrderId: fixture.providerOrderId,
    providerPaymentId: fixture.providerPaymentId,
    amount: 500,
    paymentAmount: 2300,
    captured: true,
  })
  await trackCreatedRefunds(fixture.payment.id)

  const result = await processor.processShipment(fixture.shipment.id)
  const savedShipment = await prisma.shipment.findUnique({ where: { id: fixture.shipment.id } })

  assert.equal(result.outcome, 'INELIGIBLE')
  assert.equal(providerCalls, 0)
  assert.equal(savedShipment.status, 'RECONCILIATION_REQUIRED')
  assert.equal(savedShipment.submissionState, 'NOT_SUBMITTED')
})

test('authorization before refund preserves the hold and provider IDs after success', async () => {
  const suffix = 'shipment-authorization-first'
  const fixture = await createShipmentSubmissionFixture(suffix)
  const providerStarted = createDeferred()
  const releaseProvider = createDeferred()
  let processPromise
  let providerCalls = 0
  const processor = createShipmentProcessorFixture(fixture.payment, fixture.order, {
    createCustomOrder: async () => {
      providerCalls += 1
      providerStarted.resolve()
      await releaseProvider.promise
      return { order_id: `${fixturePrefix}-${suffix}-shiprocket-order`, shipment_id: `${fixturePrefix}-${suffix}-shiprocket-shipment` }
    },
  })
  const webhookProcessor = makeProcessor()

  try {
    processPromise = processor.processShipment(fixture.shipment.id)
    await withDeadline(providerStarted.promise, 'mock Shiprocket request to start')
    const authorized = await prisma.shipment.findUnique({ where: { id: fixture.shipment.id } })
    assert.equal(authorized.status, 'SUBMISSION_AUTHORIZED')
    assert.equal(authorized.submissionState, 'IN_FLIGHT')
    assert.ok(authorized.processingLeaseToken)

    await receiveRefund(webhookProcessor, {
      suffix,
      refundId: `${fixturePrefix}-${suffix}-refund`,
      providerOrderId: fixture.providerOrderId,
      providerPaymentId: fixture.providerPaymentId,
      amount: 2300,
      paymentAmount: 2300,
      captured: true,
    })
    await trackCreatedRefunds(fixture.payment.id)

    const refundHold = await prisma.shipment.findUnique({ where: { id: fixture.shipment.id } })
    assert.equal(refundHold.status, 'RECONCILIATION_REQUIRED')
    assert.equal(refundHold.submissionState, 'IN_FLIGHT')
    assert.ok(refundHold.processingLeaseToken)

    releaseProvider.resolve()
    const result = await withDeadline(processPromise, 'shipment processor to settle')
    const savedShipment = await prisma.shipment.findUnique({ where: { id: fixture.shipment.id } })
    assert.equal(result.outcome, 'RECONCILIATION_REQUIRED')
    assert.equal(providerCalls, 1)
    assert.equal(savedShipment.status, 'RECONCILIATION_REQUIRED')
    assert.equal(savedShipment.submissionState, 'CONFIRMED_CREATED')
    assert.equal(savedShipment.shiprocketOrderId, `${fixturePrefix}-${suffix}-shiprocket-order`)
    assert.equal(savedShipment.shiprocketShipmentId, `${fixturePrefix}-${suffix}-shiprocket-shipment`)
    assert.equal(savedShipment.processingLeaseToken, null)
  } finally {
    releaseProvider.resolve()
    if (processPromise) await processPromise.catch(() => {})
  }
})

test('ambiguous Shiprocket response stays unknown and is never automatically resubmitted', async () => {
  const suffix = 'shipment-ambiguous-provider-response'
  const fixture = await createShipmentSubmissionFixture(suffix)
  let providerCalls = 0
  const processor = createShipmentProcessorFixture(fixture.payment, fixture.order, {
    createCustomOrder: async () => {
      providerCalls += 1
      throw Object.assign(new Error('mock connection lost'), { code: 'SHIPROCKET_REQUEST_UNAVAILABLE' })
    },
  })

  const first = await processor.processShipment(fixture.shipment.id)
  const retry = await processor.processShipment(fixture.shipment.id)
  const savedShipment = await prisma.shipment.findUnique({ where: { id: fixture.shipment.id } })

  assert.equal(first.outcome, 'RECONCILIATION_REQUIRED')
  assert.equal(retry.outcome, 'INELIGIBLE')
  assert.equal(providerCalls, 1)
  assert.equal(savedShipment.status, 'RECONCILIATION_REQUIRED')
  assert.equal(savedShipment.submissionState, 'UNKNOWN')
})

test('a shipment left authorized by a crashed worker is not automatically reclaimed', async () => {
  const suffix = 'shipment-worker-crash-after-authorization'
  const fixture = await createShipmentSubmissionFixture(suffix, {
    shipmentStatus: 'SUBMISSION_AUTHORIZED',
    submissionState: 'IN_FLIGHT',
    processingLeaseToken: `${fixturePrefix}-${suffix}-lease`,
  })
  let providerCalls = 0
  const processor = createShipmentProcessorFixture(fixture.payment, fixture.order, {
    createCustomOrder: async () => {
      providerCalls += 1
      return { order_id: 'unexpected', shipment_id: 'unexpected' }
    },
  })

  const result = await processor.processShipment(fixture.shipment.id)

  assert.equal(result.outcome, 'ALREADY_CLAIMED')
  assert.equal(providerCalls, 0)
  const savedShipment = await prisma.shipment.findUnique({ where: { id: fixture.shipment.id } })
  assert.equal(savedShipment.status, 'SUBMISSION_AUTHORIZED')
  assert.equal(savedShipment.submissionState, 'IN_FLIGHT')
  assert.equal(savedShipment.processingLeaseToken, `${fixturePrefix}-${suffix}-lease`)
})

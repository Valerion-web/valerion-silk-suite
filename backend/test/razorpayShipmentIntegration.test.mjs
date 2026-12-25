import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mock, test } from 'node:test'

const initialPayment = () => ({
  id: 33,
  userId: 11,
  storeId: 22,
  provider: 'RAZORPAY',
  providerOrderId: 'order_test',
  providerPaymentId: null,
  providerSignature: null,
  orderId: null,
  status: 'CREATED',
  amount: 23,
  currency: 'INR',
  idempotencyKey: 'checkout-test-key',
  paymentAttemptKey: 'checkout-test-attempt',
  checkoutSnapshot: { total: 23, currency: 'INR', cartId: 66 },
})

let activeState
let signatureValid = true
let finalizedOrderCreated = true
let signatureVerificationCalls = 0
let queueFailuresRemaining = 0
let providerOrderCalls = 0
let providerOrderCreationFailure = false
let requestedReceipt = null
let receiptLookupResult = null
let receiptLookupError = null
let receiptLookupCalls = 0
let checkoutLockCalls = 0
let transactionTail = Promise.resolve()

const matchesPaymentWhere = (payment, where = {}) => {
  if (!payment) return false
  for (const field of ['id', 'userId', 'storeId', 'provider', 'providerOrderId', 'providerPaymentId', 'idempotencyKey', 'orderId']) {
    if (where[field] !== undefined && payment[field] !== where[field]) return false
  }
  if (where.id?.not !== undefined && payment.id === where.id.not) return false
  if (where.paymentAttemptKey !== undefined && payment.paymentAttemptKey !== where.paymentAttemptKey) return false
  if (where.status !== undefined) {
    const matchesStatus = Array.isArray(where.status.in)
      ? where.status.in.includes(payment.status)
      : payment.status === where.status
    if (!matchesStatus) return false
  }
  if (where.OR && !where.OR.some((condition) => matchesPaymentWhere(payment, condition))) return false
  return true
}

const findPayment = (where) => (
  [activeState.codPayment, activeState.payment].find((payment) => matchesPaymentWhere(payment, where)) ?? null
)

const matchesEventWhere = (event, where = {}) => {
  for (const field of ['id', 'provider', 'providerEventId', 'status', 'processingLeaseToken']) {
    if (where[field] !== undefined && event[field] !== where[field]) return false
  }
  if (where.processingStartedAt?.lt
    && !(event.processingStartedAt && event.processingStartedAt < where.processingStartedAt.lt)) return false
  return true
}

const prismaFacade = {
  payment: {
    findFirst: async ({ where } = {}) => structuredClone(findPayment(where)),
    findUnique: async ({ where } = {}) => {
      if (where?.userId_storeId_paymentAttemptKey) {
        const key = where.userId_storeId_paymentAttemptKey.paymentAttemptKey
        return structuredClone([activeState.codPayment, activeState.payment]
          .find((payment) => payment?.paymentAttemptKey === key) ?? null)
      }
      return structuredClone(activeState.payment)
    },
    updateMany: async ({ where = {}, data }) => {
      const payment = findPayment(where)
      if (!payment) return { count: 0 }
      Object.assign(payment, data)
      return { count: 1 }
    },
  },
  $transaction: (callback) => {
    const current = transactionTail.then(async () => {
      const snapshot = structuredClone(activeState)
      activeState.transactionCalls += 1
      const tx = {
        $queryRaw: async () => {
          if (activeState.queryRawError) throw activeState.queryRawError
          return []
        },
        payment: {
          findFirst: async ({ where } = {}) => findPayment(where),
          updateMany: async ({ where = {}, data }) => {
            const payment = findPayment(where)
            if (!payment) return { count: 0 }
            Object.assign(payment, data)
            return { count: 1 }
          },
          findUnique: async ({ where } = {}) => (
            where?.userId_storeId_paymentAttemptKey
              ? ([activeState.codPayment, activeState.payment]
                .find((payment) => payment?.paymentAttemptKey === where.userId_storeId_paymentAttemptKey.paymentAttemptKey) ?? null)
              : activeState.payment
          ),
          findMany: async ({ where } = {}) => [activeState.codPayment, activeState.payment]
            .filter((payment) => payment && matchesPaymentWhere(payment, where))
            .map((payment) => structuredClone(payment)),
          create: async ({ data }) => {
            if ([activeState.codPayment, activeState.payment]
              .some((payment) => payment?.paymentAttemptKey === data.paymentAttemptKey)) {
              throw Object.assign(new Error('Unique payment attempt conflict'), { code: 'P2002' })
            }
            const payment = { id: 35, orderId: null, providerOrderId: null, providerPaymentId: null, ...data }
            activeState.payment = payment
            return payment
          },
          update: async ({ where, data }) => {
            const payment = findPayment(where)
            if (!payment) throw new Error('missing payment')
            Object.assign(payment, data)
            return payment
          },
        },
        order: {
          findUnique: async () => null,
          findFirst: async ({ where } = {}) => activeState.orders.find((order) => (
            order.id === where?.id
            && order.userId === where?.userId
            && order.storeId === where?.storeId
          )) ?? null,
        },
        shipment: {
          upsert: async (args) => {
            activeState.shipmentQueueCalls.push(args)
            if (queueFailuresRemaining > 0) {
              queueFailuresRemaining -= 1
              throw new Error('Shipment queue unavailable')
            }
            const existing = activeState.shipments.find((shipment) => shipment.orderId === args.where.orderId)
            if (existing) return existing
            const shipment = { id: activeState.shipments.length + 1, status: 'PENDING', ...args.create }
            activeState.shipments.push(shipment)
            return shipment
          },
          updateMany: async ({ where, data }) => {
            const shipment = activeState.shipments.find((row) => row.orderId === where.orderId
              && (!where.status || (Array.isArray(where.status.in)
                ? where.status.in.includes(row.status)
                : row.status === where.status))
              && (where.shiprocketOrderId === undefined || row.shiprocketOrderId === where.shiprocketOrderId)
              && (where.shiprocketShipmentId === undefined || row.shiprocketShipmentId === where.shiprocketShipmentId))
            if (!shipment) return { count: 0 }
            Object.assign(shipment, data)
            return { count: 1 }
          },
          order: { findUnique: async () => null },
        },
        paymentRefund: {
          findUnique: async ({ where }) => activeState.refunds.find((row) => row.razorpayRefundId === where.razorpayRefundId) ?? null,
          findMany: async ({ where }) => activeState.refunds.filter((row) => row.paymentId === where.paymentId
            && (!where.status || (Array.isArray(where.status.in)
              ? where.status.in.includes(row.status)
              : row.status === where.status))).map(({ id, amountPaise }) => ({ id, amountPaise })),
          create: async ({ data }) => {
            if (activeState.refunds.some((row) => row.razorpayRefundId === data.razorpayRefundId)) {
              throw Object.assign(new Error('duplicate refund'), { code: 'P2002' })
            }
            const row = { id: activeState.nextRefundId++, ...data }
            activeState.refunds.push(row)
            return row
          },
          update: async ({ where, data }) => {
            const row = activeState.refunds.find((refund) => refund.id === where.id)
            if (!row) throw new Error('missing refund')
            Object.assign(row, data)
            return row
          },
        },
      }

      try {
        return await callback(tx)
      } catch (error) {
        const transactionCalls = activeState.transactionCalls
        const rolledBackTransactions = activeState.rolledBackTransactions + 1
        const shipmentQueueCalls = activeState.shipmentQueueCalls
        activeState = snapshot
        activeState.transactionCalls = transactionCalls
        activeState.rolledBackTransactions = rolledBackTransactions
        activeState.shipmentQueueCalls = shipmentQueueCalls
        throw error
      }
    })
    transactionTail = current.catch(() => {})
    return current
  },
  paymentWebhookEvent: {
    create: async ({ data }) => {
      if (activeState.events.some((event) => event.provider === data.provider && event.providerEventId === data.providerEventId)) {
        throw Object.assign(new Error('duplicate webhook event'), { code: 'P2002' })
      }
      const event = { id: activeState.nextWebhookEventId++, ...data }
      activeState.events.push(event)
      return event
    },
    findUnique: async ({ where }) => activeState.events.find((event) => (
      event.provider === where.provider_providerEventId.provider
      && event.providerEventId === where.provider_providerEventId.providerEventId
    )) ?? null,
    updateMany: async ({ where, data }) => {
      const event = activeState.events.find((candidate) => (
        matchesEventWhere(candidate, { ...where, OR: undefined })
        && (!where.OR || where.OR.some((condition) => matchesEventWhere(candidate, condition)))
      ))
      if (!event) return { count: 0 }
      Object.assign(event, data)
      return { count: 1 }
    },
  },
}

mock.module(new URL('../lib/prisma.js', import.meta.url).href, {
  defaultExport: prismaFacade,
  namedExports: { prisma: prismaFacade },
})
mock.module(new URL('../controllers/customerCommerceController.js', import.meta.url).href, {
  namedExports: {
    assertPaymentCheckoutSnapshotMatchesRequest: async () => {},
    lockCustomerCheckout: async () => {
      checkoutLockCalls += 1
    },
    assertNoUnresolvedCheckoutPayment: async (_tx, req, exceptPaymentId = null) => {
      const unresolved = [activeState.codPayment, activeState.payment].find((payment) => (
        payment
        && payment.userId === req.user.id
        && payment.storeId === req.store.id
        && payment.id !== exceptPaymentId
        && ((payment.provider === 'COD' && payment.status === 'PENDING_COLLECTION')
          || (payment.provider === 'RAZORPAY'
            && payment.orderId == null
            && (['CREATED', 'AUTHORIZED', 'CAPTURED'].includes(payment.status)
              || (payment.status === 'FAILED'
                && payment.providerOrderId == null
                && payment.providerPaymentId == null))))
      ))
      if (unresolved) throw Object.assign(new Error('A previous payment attempt is unresolved'), { statusCode: 409 })
    },
    calculateTotals: async () => ({
      cart: {
        id: 66,
        items: [{ id: 70, productId: 8, variantId: 18, quantity: 1 }],
      },
      total: 23,
    }),
    createPaymentCheckoutSnapshot: (_totals, req) => ({
      version: 1,
      total: 23,
      currency: 'INR',
      cartId: 66,
      items: [{ cartItemId: 70, productId: 8, variantId: 18, quantity: 1 }],
      shippingAddress: JSON.stringify(req.body.shippingAddress),
      billingAddress: JSON.stringify(req.body.billingAddress),
    }),
    finalizeOrderFromCart: async () => {
      if (finalizedOrderCreated) activeState.ordersFinalized += 1
      return {
        order: { id: 44 },
        created: finalizedOrderCreated,
      }
    },
    finalizeAwaitingPaymentOrder: async (_tx, { orderId, payment }) => {
      const order = activeState.orders.find((candidate) => candidate.id === orderId)
      if (!order) return { order: { id: orderId, status: 'PLACED' }, finalized: false }
      if (order.status !== 'AWAITING_PAYMENT') return { order, finalized: false }
      if (payment.amount !== order.totalPrice) throw Object.assign(new Error('amount mismatch'), { statusCode: 409 })
      order.status = 'PLACED'
      activeState.ordersFinalized += 1
      activeState.legacySideEffects.inventoryDecrements.push(...order.items)
      activeState.legacySideEffects.cartRemovals.push(...order.items)
      activeState.legacySideEffects.couponUsages.push(order.couponId)
      activeState.legacySideEffects.statusHistory.push({ orderId, status: 'PLACED' })
      return { order, finalized: true }
    },
  },
})
mock.module(new URL('../services/razorpayService.js', import.meta.url).href, {
  namedExports: {
    createRazorpayOrder: async ({ amountInPaise, currency, receipt }) => {
      providerOrderCalls += 1
      requestedReceipt = receipt
      if (providerOrderCreationFailure) throw new Error('provider response was interrupted')
      return { id: 'order_created', amount: amountInPaise, currency, receipt }
    },
    findRazorpayOrderByReceipt: async () => {
      receiptLookupCalls += 1
      if (receiptLookupError) throw receiptLookupError
      return receiptLookupResult
    },
    fetchRazorpayOrderPayments: async () => [],
    verifyRazorpaySignature: () => {
      signatureVerificationCalls += 1
      return signatureValid
    },
    verifyRazorpayWebhookSignature: ({ rawBody, signature }) => (
      signature === crypto.createHmac('sha256', 'integration-webhook-secret').update(rawBody).digest('hex')
    ),
  },
})

const {
  createLegacyRazorpayOrder,
  createRazorpayOrder,
  verifyRazorpayPayment,
} = await import('../controllers/razorpayController.js')
const { createRazorpayWebhookHandler, createWebhookProcessor } = await import('../controllers/razorpayWebhookController.js')

const invokeCapturedWebhook = async (eventId = 'evt_capture') => {
  const body = Buffer.from(JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: { id: 'pay_test', order_id: 'order_test', amount: 2300, currency: 'INR' },
      },
    },
  }))
  const signature = crypto.createHmac('sha256', 'integration-webhook-secret').update(body).digest('hex')
  const response = makeResponse()
  await createRazorpayWebhookHandler({
    processor: createWebhookProcessor({ prismaClient: prismaFacade }),
  })({
    body,
    get(name) {
      return {
        'x-razorpay-signature': signature,
        'x-razorpay-event-id': eventId,
      }[name.toLowerCase()]
    },
  }, response)
  return response
}

const invokeRefundWebhook = async ({
  event = 'refund.created',
  eventId = 'evt_refund',
  refundId = 'rfnd_test',
  paymentId = 'pay_test',
  orderId = 'order_test',
  refundAmount = 500,
  paymentAmount = 2300,
  currency = 'INR',
  captured = true,
  validSignature = true,
} = {}) => {
  const body = Buffer.from(JSON.stringify({
    event,
    payload: {
      refund: {
        entity: {
          id: refundId,
          payment_id: paymentId,
          amount: refundAmount,
          currency,
          status: event === 'refund.processed' ? 'processed' : event === 'refund.failed' ? 'failed' : 'pending',
        },
      },
      payment: {
        entity: { id: paymentId, order_id: orderId, amount: paymentAmount, currency, captured },
      },
    },
  }))
  const signature = validSignature
    ? crypto.createHmac('sha256', 'integration-webhook-secret').update(body).digest('hex')
    : 'invalid'
  const response = makeResponse()
  await createRazorpayWebhookHandler({
    processor: createWebhookProcessor({ prismaClient: prismaFacade }),
  })({
    body,
    get(name) {
      return {
        'x-razorpay-signature': signature,
        'x-razorpay-event-id': eventId,
      }[name.toLowerCase()]
    },
  }, response)
  return response
}

const makeResponse = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code
    return this
  },
  json(body) {
    this.body = body
    return this
  },
})

const invokeOrder = async (request = makeRazorpayOrderRequest()) => {
  const response = makeResponse()
  let nextError = null
  await createRazorpayOrder(request, response, (error) => { nextError = error })
  return { response, nextError }
}

const makeRequest = () => ({
  user: { id: 11 },
  store: { id: 22 },
  body: {
    paymentId: 33,
    razorpay_payment_id: 'pay_test',
    razorpay_order_id: 'order_test',
    razorpay_signature: 'a'.repeat(64),
  },
})

const makeRazorpayOrderRequest = () => ({
  user: { id: 11 },
  store: { id: 22 },
  body: {
    idempotencyKey: 'checkout-test-key',
    paymentAttemptKey: 'razorpay-new-attempt',
    expectedCart: [{ productId: 8, variantId: 18, quantity: 1 }],
    shippingAddress: {
      name: '  Test Recipient ',
      phone: '+91 9876543210',
      email: 'recipient@example.test',
      line1: '  1 Main Street ',
      line2: null,
      city: 'Mumbai',
      state: 'Maharashtra',
      postalCode: '400001',
      country: 'India',
    },
  },
})

const prepare = ({ failQueue = false, queueFailures = 0, orderCreation = false } = {}) => {
  activeState = {
    payment: orderCreation ? null : initialPayment(),
    codPayment: null,
    orders: [],
    ordersFinalized: 0,
    legacySideEffects: {
      inventoryDecrements: [],
      cartRemovals: [],
      couponUsages: [],
      statusHistory: [],
    },
    shipments: [],
    shipmentQueueCalls: [],
    events: [],
    nextWebhookEventId: 1,
    refunds: [],
    nextRefundId: 1,
    transactionCalls: 0,
    rolledBackTransactions: 0,
    queryRawError: null,
  }
  transactionTail = Promise.resolve()
  queueFailuresRemaining = failQueue ? Number.POSITIVE_INFINITY : queueFailures
  signatureValid = true
  finalizedOrderCreated = true
  signatureVerificationCalls = 0
  providerOrderCalls = 0
  providerOrderCreationFailure = false
  requestedReceipt = null
  receiptLookupResult = null
  receiptLookupError = null
  receiptLookupCalls = 0
  checkoutLockCalls = 0
}

test('recovers interrupted Razorpay order creation by the same payment attempt and receipt', async () => {
  prepare({ orderCreation: true })
  providerOrderCreationFailure = true
  const first = await invokeOrder()

  assert.equal(first.nextError?.statusCode, 502)
  assert.equal(activeState.payment.status, 'CREATED')
  assert.equal(activeState.payment.providerOrderId, null)
  assert.equal(providerOrderCalls, 1)

  providerOrderCreationFailure = false
  receiptLookupResult = {
    id: 'order_recovered',
    receipt: requestedReceipt,
    amount: 2300,
    currency: 'INR',
  }
  const retry = await invokeOrder()
  assert.equal(retry.nextError, null)
  assert.equal(retry.response.statusCode, 200)
  assert.equal(retry.response.body.razorpayOrderId, 'order_recovered')
  assert.equal(activeState.payment.providerOrderId, 'order_recovered')
  assert.equal(providerOrderCalls, 1)
  assert.equal(receiptLookupCalls, 2)
})

test('receipt lookup absence and ambiguity keep the existing CREATED payment blocked', async (t) => {
  await t.test('absent receipt', async () => {
    prepare({ orderCreation: true })
    providerOrderCreationFailure = true
    await invokeOrder()
    const retry = await invokeOrder()
    assert.equal(retry.nextError?.statusCode, 409)
    assert.equal(activeState.payment.status, 'CREATED')
    assert.equal(activeState.payment.providerOrderId, null)
    assert.equal(providerOrderCalls, 1)
  })

  await t.test('multiple receipt matches', async () => {
    prepare({ orderCreation: true })
    providerOrderCreationFailure = true
    await invokeOrder()
    receiptLookupError = Object.assign(new Error('multiple receipt matches'), {
      code: 'RAZORPAY_RECEIPT_AMBIGUOUS',
    })
    const retry = await invokeOrder()
    assert.equal(retry.nextError?.statusCode, 409)
    assert.match(retry.nextError.message, /multiple receipt matches/)
    assert.equal(activeState.payment.status, 'CREATED')
    assert.equal(activeState.payment.providerOrderId, null)
    assert.equal(providerOrderCalls, 1)
  })
})

test('a FAILED attempt without a provider Order stays blocked when receipt reconciliation is inconclusive', async (t) => {
  const cases = [
    {
      name: 'empty receipt result',
      error: null,
    },
    {
      name: 'receipt lookup failure',
      error: new Error('receipt lookup unavailable'),
    },
    {
      name: 'ambiguous receipt result',
      error: Object.assign(new Error('multiple receipt matches'), {
        code: 'RAZORPAY_RECEIPT_AMBIGUOUS',
      }),
    },
  ]

  for (const { name, error } of cases) {
    await t.test(name, async () => {
      prepare({ orderCreation: true })
      providerOrderCreationFailure = true
      await invokeOrder()
      activeState.payment.status = 'FAILED'
      receiptLookupError = error

      const retry = await invokeOrder()
      assert.equal(
        retry.nextError?.statusCode,
        409,
        retry.nextError?.message,
      )
      assert.match(retry.nextError.message, /blocked for manual review|reconciliation failed|multiple receipt matches/)
      assert.equal(activeState.payment.status, 'FAILED')
      assert.equal(activeState.payment.providerOrderId, null)
      assert.equal(providerOrderCalls, 1)

      const newAttemptRequest = makeRazorpayOrderRequest()
      newAttemptRequest.body.paymentAttemptKey = 'razorpay-follow-up-attempt'
      const newAttempt = await invokeOrder(newAttemptRequest)
      assert.equal(newAttempt.nextError?.statusCode, 409)
      assert.match(newAttempt.nextError.message, /previous payment attempt is unresolved/)
      assert.equal(activeState.payment.status, 'FAILED')
      assert.equal(activeState.payment.providerOrderId, null)
      assert.equal(providerOrderCalls, 1)
    })
  }
})

test('recovers a FAILED payment when the existing receipt identifies its provider Order', async () => {
  prepare({ orderCreation: true })
  providerOrderCreationFailure = true
  await invokeOrder()
  activeState.payment.status = 'FAILED'
  receiptLookupResult = {
    id: 'order_recovered_failed',
    receipt: requestedReceipt,
    amount: 2300,
    currency: 'INR',
  }

  const retry = await invokeOrder()

  assert.equal(retry.nextError, null)
  assert.equal(retry.response.statusCode, 200)
  assert.equal(retry.response.body.razorpayOrderId, 'order_recovered_failed')
  assert.equal(activeState.payment.status, 'CREATED')
  assert.equal(activeState.payment.providerOrderId, 'order_recovered_failed')
  assert.equal(providerOrderCalls, 1)
})

test('rejects a receipt match that does not match the payment before attaching its provider order ID', async () => {
  prepare({ orderCreation: true })
  providerOrderCreationFailure = true
  await invokeOrder()
  receiptLookupResult = {
    id: 'order_wrong',
    receipt: 'haston_test_receipt',
    amount: 1,
    currency: 'INR',
  }

  const retry = await invokeOrder()

  assert.equal(retry.nextError?.statusCode, 409)
  assert.equal(activeState.payment.providerOrderId, null)
  assert.equal(activeState.payment.status, 'CREATED')
})

test('rejects a malformed provider order ID before attaching it to an existing payment', async () => {
  prepare({ orderCreation: true })
  providerOrderCreationFailure = true
  await invokeOrder()
  receiptLookupResult = {
    id: 'not-an-order-id',
    receipt: requestedReceipt,
    amount: 2300,
    currency: 'INR',
  }

  const retry = await invokeOrder()

  assert.equal(retry.nextError?.statusCode, 409)
  assert.equal(activeState.payment.providerOrderId, null)
  assert.equal(activeState.payment.status, 'CREATED')
})

test('does not create a Razorpay payment attempt for a COD-reserved checkout key', async () => {
  prepare()
  activeState.codPayment = {
    id: 34,
    userId: 11,
    storeId: 22,
    provider: 'COD',
    status: 'PENDING_COLLECTION',
    idempotencyKey: 'checkout-test-key',
  }
  const response = makeResponse()
  let nextError = null

  await createRazorpayOrder(makeRazorpayOrderRequest(), response, (error) => { nextError = error })

  assert.equal(nextError?.statusCode, 409)
  assert.match(nextError.message, /reserved for cash on delivery/)
  assert.equal(activeState.transactionCalls, 1)
  assert.equal(activeState.shipments.length, 0)
  assert.equal(activeState.ordersFinalized, 0)
})

test('does not switch from an unresolved COD payment across checkout keys', async () => {
  prepare({ orderCreation: true })
  activeState.codPayment = {
    id: 34,
    userId: 11,
    storeId: 22,
    provider: 'COD',
    status: 'PENDING_COLLECTION',
    idempotencyKey: 'cod-from-another-session',
    paymentAttemptKey: 'cod_cod-from-another-session',
    orderId: 44,
  }
  const request = makeRazorpayOrderRequest()
  request.body.idempotencyKey = 'razorpay-from-this-session'
  const { response, nextError } = await invokeOrder(request)
  assert.equal(nextError?.statusCode, 409)
  assert.match(nextError.message, /previous payment attempt is unresolved/)
  assert.equal(response.statusCode, 200)
  assert.equal(activeState.payment, null)
  assert.equal(providerOrderCalls, 0)
})

test('rejects Razorpay creation when the backend cart changed after synchronization', async () => {
  prepare({ orderCreation: true })
  const request = makeRazorpayOrderRequest()
  request.body.expectedCart[0].quantity = 2
  const { response, nextError } = await invokeOrder(request)
  assert.equal(nextError?.statusCode, 409)
  assert.match(nextError.message, /cart changed after synchronization/)
  assert.equal(activeState.payment, null)
  assert.equal(providerOrderCalls, 0)
})

test('rejects prepaid checkout with an incomplete shipping address before creating records', async () => {
  prepare({ orderCreation: true })
  const request = makeRazorpayOrderRequest()
  delete request.body.shippingAddress.city

  const { nextError } = await invokeOrder(request)

  assert.equal(nextError?.statusCode, 400)
  assert.match(nextError.message, /valid shipping contact and address details/)
  assert.equal(activeState.transactionCalls, 0)
  assert.equal(activeState.payment, null)
  assert.equal(providerOrderCalls, 0)
})

test('creates prepaid checkout with a normalized shipping address and billing fallback', async () => {
  prepare({ orderCreation: true })

  const { response, nextError } = await invokeOrder()

  assert.equal(nextError, null)
  assert.equal(response.statusCode, 201)
  assert.equal(activeState.transactionCalls, 1)
  assert.equal(providerOrderCalls, 1)
  assert.deepEqual(JSON.parse(activeState.payment.checkoutSnapshot.shippingAddress), {
    name: 'Test Recipient',
    phone: '+91 9876543210',
    email: 'recipient@example.test',
    line1: '1 Main Street',
    line2: null,
    city: 'Mumbai',
    state: 'Maharashtra',
    postalCode: '400001',
    country: 'India',
  })
  assert.equal(
    activeState.payment.checkoutSnapshot.billingAddress,
    activeState.payment.checkoutSnapshot.shippingAddress,
  )
})

test('serializes competing Razorpay attempts from separate sessions', async () => {
  prepare({ orderCreation: true })
  const firstRequest = makeRazorpayOrderRequest()
  firstRequest.body.idempotencyKey = 'checkout-first-session'
  firstRequest.body.paymentAttemptKey = 'attempt-first-session'
  const secondRequest = makeRazorpayOrderRequest()
  secondRequest.body.idempotencyKey = 'checkout-second-session'
  secondRequest.body.paymentAttemptKey = 'attempt-second-session'

  const [first, second] = await Promise.all([
    invokeOrder(firstRequest),
    invokeOrder(secondRequest),
  ])
  assert.equal(first.response.statusCode, 201)
  assert.equal(first.nextError, null)
  assert.equal(second.nextError?.statusCode, 409)
  assert.match(second.nextError.message, /previous payment attempt is unresolved/)
  assert.equal(checkoutLockCalls, 2)
  assert.equal(activeState.payment.paymentAttemptKey, 'attempt-first-session')
  assert.equal(providerOrderCalls, 1)
})

test('replays an identical Razorpay request without creating another payment order', async () => {
  prepare({ orderCreation: true })
  const first = await invokeOrder()
  const replay = await invokeOrder()
  assert.equal(first.nextError, null)
  assert.equal(first.response.statusCode, 201)
  assert.equal(first.response.body.orderId, null)
  assert.equal(replay.nextError, null)
  assert.equal(replay.response.statusCode, 200)
  assert.equal(replay.response.body.orderId, null)
  assert.equal(replay.response.body.paymentId, first.response.body.paymentId)
  assert.equal(providerOrderCalls, 1)
})

test('blocks a new attempt after ambiguous failure but allows another checkout after finalization', async (t) => {
  await t.test('failed attempt with no known provider Order remains unresolved', async () => {
    prepare({ orderCreation: true })
    activeState.payment = {
      ...initialPayment(),
      status: 'FAILED',
      orderId: null,
      providerOrderId: null,
      providerPaymentId: null,
      paymentAttemptKey: 'previous-attempt',
      idempotencyKey: 'previous-checkout',
    }
    const request = makeRazorpayOrderRequest()
    request.body.idempotencyKey = 'previous-checkout'
    request.body.paymentAttemptKey = 'new-attempt'

    const { response, nextError } = await invokeOrder(request)

    assert.equal(nextError?.statusCode, 409)
    assert.match(nextError.message, /previous payment attempt is unresolved/)
    assert.equal(response.statusCode, 200)
    assert.equal(activeState.payment.paymentAttemptKey, 'previous-attempt')
    assert.equal(providerOrderCalls, 0)
  })

  await t.test('completed order', async () => {
    prepare({ orderCreation: true })
    activeState.payment = {
      ...initialPayment(),
      status: 'AUTHORIZED',
      orderId: 44,
      providerOrderId: 'order_completed',
      providerPaymentId: 'pay_completed',
      paymentAttemptKey: 'previous-attempt',
      idempotencyKey: 'previous-checkout',
    }
    const request = makeRazorpayOrderRequest()
    request.body.idempotencyKey = 'new-checkout'
    request.body.paymentAttemptKey = 'new-attempt'

    const { response, nextError } = await invokeOrder(request)

    assert.equal(nextError, null)
    assert.equal(response.statusCode, 201)
    assert.equal(activeState.payment.paymentAttemptKey, 'new-attempt')
    assert.equal(providerOrderCalls, 1)
  })
})

test('payment lookup mock enforces COD user and store filters', async (t) => {
  for (const field of ['userId', 'storeId']) {
    await t.test(`mismatched ${field}`, async () => {
      prepare()
      activeState.codPayment = {
        id: 34,
        userId: 11,
        storeId: 22,
        provider: 'COD',
        status: 'PENDING_COLLECTION',
        idempotencyKey: 'checkout-test-key',
      }
      const where = {
        id: 34,
        userId: 11,
        storeId: 22,
        idempotencyKey: 'checkout-test-key',
        provider: 'COD',
      }
      assert.equal(findPayment(where), activeState.codPayment)
      assert.equal(findPayment({ ...where, [field]: 99 }), null)
    })
  }
})

test('queues one shipment after successful Razorpay order finalization', async () => {
  prepare()
  const response = makeResponse()

  await verifyRazorpayPayment(makeRequest(), response)

  assert.equal(response.statusCode, 200)
  assert.equal(activeState.payment.orderId, 44)
  assert.equal(activeState.payment.status, 'AUTHORIZED')
  assert.deepEqual(activeState.shipments, [{ id: 1, orderId: 44, status: 'PENDING' }])
  assert.equal(activeState.shipmentQueueCalls.length, 1)
  assert.deepEqual(activeState.shipmentQueueCalls[0], {
    where: { orderId: 44 },
    create: { orderId: 44 },
    update: {},
  })
})

test('capture webhook before browser verification finalizes one Order and Shipment', async () => {
  prepare()

  const webhookResponse = await invokeCapturedWebhook('evt_capture_before_browser')
  const browserResponse = makeResponse()
  await verifyRazorpayPayment(makeRequest(), browserResponse)

  assert.equal(webhookResponse.statusCode, 200)
  assert.equal(browserResponse.statusCode, 200)
  assert.equal(activeState.payment.status, 'CAPTURED')
  assert.equal(activeState.payment.providerPaymentId, 'pay_test')
  assert.equal(activeState.payment.orderId, 44)
  assert.equal(activeState.ordersFinalized, 1)
  assert.equal(activeState.shipments.length, 1)
})

test('browser verification before capture webhook finalizes one Order and Shipment', async () => {
  prepare()

  const browserResponse = makeResponse()
  await verifyRazorpayPayment(makeRequest(), browserResponse)
  const webhookResponse = await invokeCapturedWebhook('evt_capture_after_browser')

  assert.equal(browserResponse.statusCode, 200)
  assert.equal(webhookResponse.statusCode, 200)
  assert.equal(activeState.payment.status, 'CAPTURED')
  assert.equal(activeState.payment.orderId, 44)
  assert.equal(activeState.ordersFinalized, 1)
  assert.equal(activeState.shipments.length, 1)
})

const prepareLegacyLinkedOrder = () => {
  prepare()
  activeState.payment.orderId = 44
  activeState.orders.push({
    id: 44,
    status: 'AWAITING_PAYMENT',
    totalPrice: 23,
    couponId: 7,
    items: [{ productId: 8, variantId: 18, quantity: 1, price: 23 }],
  })
}

test('legacy order-first Razorpay checkout uses the saved Order and preserves orderId responses', async () => {
  prepare({ orderCreation: true })
  activeState.orders.push({
    id: 44,
    userId: 11,
    storeId: 22,
    status: 'AWAITING_PAYMENT',
    totalPrice: 23,
    currency: 'INR',
    idempotencyKey: 'legacy-checkout-key',
    couponId: null,
    items: [{ productId: 8, variantId: 18, quantity: 1, price: 23 }],
  })
  const request = {
    user: { id: 11 },
    store: { id: 22 },
    body: { orderId: 44, amount: 0.01 },
  }
  const response = makeResponse()
  let nextError = null

  await createLegacyRazorpayOrder(request, response, (error) => { nextError = error })

  assert.equal(nextError, null)
  assert.equal(response.statusCode, 201)
  assert.equal(response.body.orderId, 44)
  assert.equal(response.body.amount, 2300)
  assert.equal(activeState.payment.orderId, 44)
  assert.equal(activeState.payment.amount, 23)
  assert.equal(activeState.payment.checkoutSnapshot, undefined)
  assert.equal(providerOrderCalls, 1)

  const retryResponse = makeResponse()
  await createLegacyRazorpayOrder(request, retryResponse, (error) => { nextError = error })
  assert.equal(nextError, null)
  assert.equal(retryResponse.statusCode, 200)
  assert.equal(retryResponse.body.orderId, 44)
  assert.equal(providerOrderCalls, 1)

  const verificationRequest = makeRequest()
  verificationRequest.body.paymentId = activeState.payment.id
  verificationRequest.body.razorpay_order_id = activeState.payment.providerOrderId
  const verificationResponse = makeResponse()
  await verifyRazorpayPayment(verificationRequest, verificationResponse)

  assert.equal(verificationResponse.statusCode, 200)
  assert.equal(verificationResponse.body.orderId, 44)
  assert.equal(activeState.orders[0].status, 'PLACED')
  assert.equal(activeState.ordersFinalized, 1)
})

test('verification finalizes an already-linked legacy AWAITING_PAYMENT Order from persisted data', async () => {
  prepareLegacyLinkedOrder()
  const request = makeRequest()
  request.body.items = [{ productId: 99, quantity: 500, price: 0.01 }]
  const response = makeResponse()

  await verifyRazorpayPayment(request, response)

  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.body, { success: true, orderId: 44, paymentStatus: 'AUTHORIZED' })
  assert.equal(activeState.orders[0].status, 'PLACED')
  assert.equal(activeState.payment.status, 'AUTHORIZED')
  assert.equal(activeState.payment.orderId, 44)
  assert.equal(activeState.ordersFinalized, 1)
  assert.deepEqual(activeState.legacySideEffects, {
    inventoryDecrements: [{ productId: 8, variantId: 18, quantity: 1, price: 23 }],
    cartRemovals: [{ productId: 8, variantId: 18, quantity: 1, price: 23 }],
    couponUsages: [7],
    statusHistory: [{ orderId: 44, status: 'PLACED' }],
  })
})

test('repeat verification does not finalize an already-placed legacy Order twice', async () => {
  prepareLegacyLinkedOrder()
  const firstResponse = makeResponse()
  const retryResponse = makeResponse()

  await verifyRazorpayPayment(makeRequest(), firstResponse)
  await verifyRazorpayPayment(makeRequest(), retryResponse)

  assert.equal(firstResponse.statusCode, 200)
  assert.equal(retryResponse.statusCode, 200)
  assert.equal(activeState.ordersFinalized, 1)
  assert.equal(activeState.legacySideEffects.statusHistory.length, 1)
  assert.equal(activeState.legacySideEffects.inventoryDecrements.length, 1)
  assert.equal(activeState.legacySideEffects.couponUsages.length, 1)
  assert.equal(activeState.shipments.length, 1)
})

test('concurrent verification retries finalize a legacy Order once', async () => {
  prepareLegacyLinkedOrder()
  const firstResponse = makeResponse()
  const secondResponse = makeResponse()

  await Promise.all([
    verifyRazorpayPayment(makeRequest(), firstResponse),
    verifyRazorpayPayment(makeRequest(), secondResponse),
  ])

  assert.equal(firstResponse.statusCode, 200)
  assert.equal(secondResponse.statusCode, 200)
  assert.equal(activeState.orders[0].status, 'PLACED')
  assert.equal(activeState.ordersFinalized, 1)
  assert.equal(activeState.legacySideEffects.inventoryDecrements.length, 1)
  assert.equal(activeState.legacySideEffects.cartRemovals.length, 1)
  assert.equal(activeState.legacySideEffects.couponUsages.length, 1)
  assert.equal(activeState.legacySideEffects.statusHistory.length, 1)
})

test('legacy finalization and payment claim roll back when shipment queuing fails', async () => {
  prepareLegacyLinkedOrder()
  queueFailuresRemaining = 1
  const response = makeResponse()

  await verifyRazorpayPayment(makeRequest(), response)

  assert.equal(response.statusCode, 500)
  assert.equal(activeState.orders[0].status, 'AWAITING_PAYMENT')
  assert.equal(activeState.payment.status, 'CREATED')
  assert.equal(activeState.payment.providerPaymentId, null)
  assert.equal(activeState.ordersFinalized, 0)
  assert.deepEqual(activeState.legacySideEffects, {
    inventoryDecrements: [],
    cartRemovals: [],
    couponUsages: [],
    statusHistory: [],
  })
  assert.deepEqual(activeState.shipments, [])
})

test('maps wrapped P2010 PostgreSQL serialization failures to a retryable conflict', async () => {
  prepareLegacyLinkedOrder()
  activeState.queryRawError = Object.assign(new Error('Raw query failed'), {
    code: 'P2010',
    meta: {
      driverAdapterError: {
        cause: { originalCode: '40001' },
      },
    },
  })
  const response = makeResponse()

  await verifyRazorpayPayment(makeRequest(), response)

  assert.equal(response.statusCode, 409)
  assert.deepEqual(response.body, {
    message: 'Order finalization is in progress; retry verification',
  })
  assert.equal(activeState.rolledBackTransactions, 1)
  assert.equal(activeState.orders[0].status, 'AWAITING_PAYMENT')
  assert.equal(activeState.payment.status, 'CREATED')
  assert.equal(activeState.payment.providerPaymentId, null)
  assert.equal(activeState.ordersFinalized, 0)
  assert.deepEqual(activeState.legacySideEffects, {
    inventoryDecrements: [],
    cartRemovals: [],
    couponUsages: [],
    statusHistory: [],
  })
  assert.deepEqual(activeState.shipments, [])
})

test('concurrent browser verification and capture webhook converge idempotently', async () => {
  prepare()
  const browserResponse = makeResponse()

  const [webhookResponse] = await Promise.all([
    invokeCapturedWebhook('evt_capture_concurrent'),
    verifyRazorpayPayment(makeRequest(), browserResponse),
  ])

  assert.equal(webhookResponse.statusCode, 200)
  assert.equal(browserResponse.statusCode, 200)
  assert.equal(activeState.payment.status, 'CAPTURED')
  assert.equal(activeState.payment.orderId, 44)
  assert.equal(activeState.ordersFinalized, 1)
  assert.equal(activeState.shipments.length, 1)
})

test('capture before browser verification still preserves a pending refund fulfillment hold', async () => {
  prepare()
  const refundResponse = await invokeRefundWebhook({ eventId: 'evt_refund_before_capture', captured: false })
  const captureResponse = await invokeCapturedWebhook('evt_capture_after_refund')
  const browserResponse = makeResponse()
  await verifyRazorpayPayment(makeRequest(), browserResponse)

  assert.equal(refundResponse.statusCode, 200)
  assert.equal(captureResponse.statusCode, 200)
  assert.equal(browserResponse.statusCode, 200)
  assert.equal(activeState.payment.status, 'CAPTURED')
  assert.equal(activeState.ordersFinalized, 1)
  assert.equal(activeState.refunds.length, 1)
  assert.equal(activeState.shipments.length, 1)
  assert.equal(activeState.shipments[0].status, 'RECONCILIATION_REQUIRED')
})

test('a full refund before capture prevents later capture from finalizing an order', async () => {
  prepare()
  activeState.payment.status = 'AUTHORIZED'
  activeState.payment.providerPaymentId = 'pay_test'
  const refundResponse = await invokeRefundWebhook({
    event: 'refund.processed',
    eventId: 'evt_full_refund_before_capture',
    refundAmount: 2300,
    captured: true,
  })
  const captureResponse = await invokeCapturedWebhook('evt_capture_after_full_refund')

  assert.equal(refundResponse.statusCode, 200)
  assert.equal(captureResponse.statusCode, 200)
  const captureEvent = await prismaFacade.paymentWebhookEvent.findUnique({
    where: {
      provider_providerEventId: {
        provider: 'RAZORPAY',
        providerEventId: 'evt_capture_after_full_refund',
      },
    },
  })
  assert.equal(captureEvent.status, 'REJECTED')
  assert.equal(captureEvent.rejectionReason, 'FULL_REFUND_PRECEDED_CAPTURE')
  assert.equal(activeState.payment.status, 'REFUNDED')
  assert.equal(activeState.ordersFinalized, 0)
  assert.equal(activeState.shipments.length, 0)
})

test('partial refund followed by capture holds shipment for reconciliation', async () => {
  prepare()
  activeState.payment.status = 'AUTHORIZED'
  activeState.payment.providerPaymentId = 'pay_test'

  const refundResponse = await invokeRefundWebhook({
    event: 'refund.processed',
    eventId: 'evt_partial_before_capture',
    refundAmount: 500,
    captured: true,
  })
  const captureResponse = await invokeCapturedWebhook('evt_capture_after_partial_refund')

  assert.equal(refundResponse.statusCode, 200)
  assert.equal(captureResponse.statusCode, 200)
  assert.equal(activeState.payment.status, 'CAPTURED')
  assert.equal(activeState.ordersFinalized, 1)
  assert.equal(activeState.shipments.length, 1)
  assert.equal(activeState.shipments[0].status, 'RECONCILIATION_REQUIRED')
})

test('browser-supplied payment status cannot mark an authorization as captured', async () => {
  prepare()
  const request = makeRequest()
  request.body.paymentStatus = 'CAPTURED'
  const response = makeResponse()

  await verifyRazorpayPayment(request, response)

  assert.equal(response.statusCode, 200)
  assert.equal(activeState.payment.status, 'AUTHORIZED')
})

test('rolls back payment and order transaction when shipment queueing fails', async () => {
  prepare({ failQueue: true })
  const response = makeResponse()

  await verifyRazorpayPayment(makeRequest(), response)

  assert.equal(response.statusCode, 500)
  assert.equal(activeState.rolledBackTransactions, 1)
  assert.equal(activeState.payment.status, 'CREATED')
  assert.equal(activeState.payment.providerPaymentId, null)
  assert.equal(activeState.payment.orderId, null)
  assert.deepEqual(activeState.shipments, [])
  assert.equal(activeState.shipmentQueueCalls.length, 1)
})

test('retry after queue failure finalizes one order and queues one shipment', async () => {
  prepare({ queueFailures: 1 })

  const firstResponse = makeResponse()
  await verifyRazorpayPayment(makeRequest(), firstResponse)

  assert.equal(firstResponse.statusCode, 500)
  assert.equal(activeState.rolledBackTransactions, 1)
  assert.equal(activeState.payment.status, 'CREATED')
  assert.equal(activeState.payment.providerPaymentId, null)
  assert.equal(activeState.payment.orderId, null)
  assert.equal(activeState.ordersFinalized, 0)
  assert.deepEqual(activeState.shipments, [])

  const retryResponse = makeResponse()
  await verifyRazorpayPayment(makeRequest(), retryResponse)

  assert.equal(retryResponse.statusCode, 200)
  assert.equal(activeState.rolledBackTransactions, 1)
  assert.equal(activeState.transactionCalls, 2)
  assert.equal(signatureVerificationCalls, 2)
  assert.equal(activeState.payment.status, 'AUTHORIZED')
  assert.equal(activeState.payment.providerPaymentId, 'pay_test')
  assert.equal(activeState.payment.orderId, 44)
  assert.equal(activeState.ordersFinalized, 1)
  assert.equal(activeState.shipmentQueueCalls.length, 2)
  assert.deepEqual(activeState.shipments, [{ id: 1, orderId: 44, status: 'PENDING' }])
})

test('does not queue an order when Razorpay verification fails', async () => {
  prepare()
  signatureValid = false
  const response = makeResponse()

  await verifyRazorpayPayment(makeRequest(), response)

  assert.equal(response.statusCode, 400)
  assert.equal(activeState.transactionCalls, 0)
  assert.equal(activeState.shipmentQueueCalls.length, 0)
  assert.deepEqual(activeState.shipments, [])
})

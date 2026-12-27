import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

const state = {
  payments: [],
  orders: [],
  webhookEvents: [],
  providerPayments: [],
  providerError: null,
}

const matches = (record, where) => Object.entries(where).every(([key, value]) => {
  if (key === 'status' && value && typeof value === 'object' && 'in' in value) {
    return value.in.includes(record.status)
  }
  return record[key] === value
})

const prisma = {
  payment: {
    findFirst: async ({ where }) => state.payments.find((payment) => matches(payment, where)) ?? null,
    findMany: async ({ where }) => state.payments.filter((payment) => matches(payment, where)),
  },
  order: {
    findFirst: async ({ where }) => state.orders.find((order) => matches(order, where)) ?? null,
  },
  paymentWebhookEvent: {
    findFirst: async ({ where }) => state.webhookEvents.find((event) => matches(event, where)) ?? null,
  },
}

mock.module(new URL('../lib/prisma.js', import.meta.url).href, {
  defaultExport: prisma,
  namedExports: { prisma },
})
mock.module(new URL('../services/razorpayService.js', import.meta.url).href, {
  namedExports: {
    fetchRazorpayOrderPayments: async () => {
      if (state.providerError) throw state.providerError
      return state.providerPayments
    },
  },
})

const { getRazorpayPaymentStatus } = await import('../controllers/razorpayPaymentStatusController.js')

const response = () => ({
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

const request = (body = {}) => ({
  user: { id: 11 },
  store: { id: 22 },
  body: { idempotencyKey: 'checkout-test-key', paymentAttemptKey: 'razorpay-attempt', ...body },
})

const invoke = async (body) => {
  const res = response()
  let nextError = null
  await getRazorpayPaymentStatus(request(body), res, (error) => { nextError = error })
  return { res, nextError }
}

const razorpayPayment = (overrides = {}) => ({
  id: 4,
  userId: 11,
  storeId: 22,
  provider: 'RAZORPAY',
  status: 'CREATED',
  amount: 23,
  currency: 'INR',
  orderId: null,
  providerOrderId: 'order_test',
  providerPaymentId: null,
  idempotencyKey: 'checkout-test-key',
  paymentAttemptKey: 'razorpay-attempt',
  order: null,
  ...overrides,
})

const reset = () => {
  state.payments = []
  state.orders = []
  state.webhookEvents = []
  state.providerPayments = []
  state.providerError = null
}

test('reports no attempt only when scoped checkout records are absent', async () => {
  reset()
  const { res, nextError } = await invoke()
  assert.equal(nextError, null)
  assert.deepEqual(res.body, {
    status: 'NO_ATTEMPT',
    checkoutWinner: null,
    orderId: null,
    retryDisposition: 'NEW_ATTEMPT',
  })

  state.payments.push(razorpayPayment({ providerOrderId: null }))
  const unresolved = await invoke()
  assert.equal(unresolved.res.body.status, 'UNRESOLVED')
  assert.equal(unresolved.res.body.retryDisposition, 'BLOCK')
})

test('recovers CREATED attempts only after a complete provider lookup confirms terminal payments', async () => {
  reset()
  state.payments.push(razorpayPayment())
  state.providerPayments = [{
    id: 'pay_failed',
    orderId: 'order_test',
    amount: 2300,
    currency: 'INR',
    status: 'failed',
  }]

  const recovered = await invoke()
  assert.deepEqual(recovered.res.body, {
    status: 'CREATED',
    checkoutWinner: null,
    orderId: null,
    retryDisposition: 'SAME_ATTEMPT',
  })

  state.providerPayments = [{ ...state.providerPayments[0], status: 'created' }]
  const pending = await invoke()
  assert.equal(pending.res.body.status, 'UNRESOLVED')
  assert.equal(pending.res.body.retryDisposition, 'BLOCK')

  state.providerError = new Error('provider lookup unavailable')
  const unknown = await invoke()
  assert.equal(unknown.res.body.status, 'UNRESOLVED')
})

test('does not classify a FAILED payment with no provider payment records as a safe new attempt', async () => {
  reset()
  state.payments.push(razorpayPayment({ status: 'FAILED' }))
  const noProviderPayments = await invoke()
  assert.equal(noProviderPayments.res.body.status, 'UNRESOLVED')
  assert.equal(noProviderPayments.res.body.retryDisposition, 'BLOCK')

  state.providerPayments = [{
    id: 'pay_failed',
    orderId: 'order_test',
    amount: 2300,
    currency: 'INR',
    status: 'failed',
  }]
  const confirmedFailure = await invoke()
  assert.deepEqual(confirmedFailure.res.body, {
    status: 'FAILED',
    checkoutWinner: null,
    orderId: null,
    retryDisposition: 'NEW_ATTEMPT',
  })
})

test('reports existing AUTHORIZED and CAPTURED Razorpay orders accurately', async (t) => {
  for (const paymentStatus of ['AUTHORIZED', 'CAPTURED']) {
    await t.test(paymentStatus, async () => {
      reset()
      const order = { id: 41, userId: 11, storeId: 22 }
      state.orders.push(order)
      state.payments.push(razorpayPayment({
        status: paymentStatus,
        orderId: order.id,
        providerPaymentId: 'pay_authorized',
        order,
      }))
      const { res, nextError } = await invoke()
      assert.equal(nextError, null)
      assert.deepEqual(res.body, {
        status: paymentStatus,
        checkoutWinner: 'RAZORPAY',
        orderId: 41,
        retryDisposition: 'BLOCK',
      })
    })
  }
})

test('reports REFUNDED accurately with retry disposition based on order finalization', async (t) => {
  await t.test('a fully refunded attempt without an order permits a new attempt', async () => {
    reset()
    state.payments.push(razorpayPayment({ status: 'REFUNDED' }))

    const { res, nextError } = await invoke()

    assert.equal(nextError, null)
    assert.deepEqual(res.body, {
      status: 'REFUNDED',
      checkoutWinner: null,
      orderId: null,
      retryDisposition: 'NEW_ATTEMPT',
    })
  })

  await t.test('a refunded payment linked to an order keeps Razorpay as winner and blocks retry', async () => {
    reset()
    const order = { id: 61, userId: 11, storeId: 22 }
    state.orders.push(order)
    state.payments.push(razorpayPayment({
      status: 'REFUNDED',
      orderId: order.id,
      providerPaymentId: 'pay_refunded',
      order,
    }))

    const { res, nextError } = await invoke()

    assert.equal(nextError, null)
    assert.deepEqual(res.body, {
      status: 'REFUNDED',
      checkoutWinner: 'RAZORPAY',
      orderId: 61,
      retryDisposition: 'BLOCK',
    })
  })
})

test('reports COD winner and elevates late Razorpay payment evidence to manual review', async () => {
  reset()
  const order = { id: 51, userId: 11, storeId: 22 }
  state.orders.push(order)
  state.payments.push(
    razorpayPayment(),
    {
      id: 5,
      userId: 11,
      storeId: 22,
      provider: 'COD',
      status: 'PENDING_COLLECTION',
      orderId: order.id,
      idempotencyKey: 'checkout-test-key',
      order,
    },
  )

  const codWon = await invoke({ paymentAttemptKey: undefined })
  assert.deepEqual(codWon.res.body, {
    status: 'COD_WON',
    checkoutWinner: 'COD',
    orderId: 51,
    retryDisposition: 'BLOCK',
  })

  state.webhookEvents.push({
    id: 1,
    paymentId: 4,
    provider: 'RAZORPAY',
    status: 'REJECTED',
    rejectionReason: 'LATE_RAZORPAY_PAYMENT_AFTER_COD',
  })
  const latePayment = await invoke({ paymentAttemptKey: undefined })
  assert.deepEqual(latePayment.res.body, {
    status: 'MANUAL_REVIEW',
    checkoutWinner: 'COD',
    orderId: 51,
    retryDisposition: 'BLOCK',
  })
})

test('returns the unresolved contract with no winner, no order, and blocked retry', async () => {
  reset()
  state.payments.push(razorpayPayment({ paymentAttemptKey: 'another-attempt' }))

  const { res, nextError } = await invoke({ paymentAttemptKey: 'missing-attempt' })

  assert.equal(nextError, null)
  assert.deepEqual(res.body, {
    status: 'UNRESOLVED',
    checkoutWinner: null,
    orderId: null,
    retryDisposition: 'BLOCK',
  })
})

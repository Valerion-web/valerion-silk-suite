import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mock, test } from 'node:test'

let activeHarness
let failShipmentQueue = false
let providerPaymentsForCod = []
let providerLookupError = null
let providerLookupCalls = 0

const prismaFacade = {
  $transaction: (callback) => activeHarness.transaction(callback),
  payment: {
    findMany: (args) => activeHarness.paymentFindMany(args),
    findUnique: (args) => activeHarness.paymentFindUnique(args),
    updateMany: (args) => activeHarness.paymentUpdateMany(args),
  },
}

mock.module(new URL('../lib/prisma.js', import.meta.url).href, {
  defaultExport: prismaFacade,
  namedExports: { prisma: prismaFacade },
})
mock.module(new URL('../services/customerOrderTracking.js', import.meta.url).href, {
  namedExports: { createOrderTrackingHandler: () => async () => {} },
})
mock.module(new URL('../services/shipmentQueue.js', import.meta.url).href, {
  namedExports: {
    queueShipment: async (tx, orderId) => tx.shipment.upsert({
      where: { orderId },
      create: { orderId },
      update: {},
    }),
  },
})
mock.module(new URL('../services/razorpayService.js', import.meta.url).href, {
  namedExports: {
    fetchRazorpayOrderPayments: async () => {
      providerLookupCalls += 1
      if (providerLookupError) throw providerLookupError
      return providerPaymentsForCod
    },
    createRazorpayOrder: async ({ amountInPaise, currency, receipt }) => ({
      id: 'order_concurrent',
      amount: amountInPaise,
      currency,
      receipt,
    }),
    findRazorpayOrderByReceipt: async () => null,
    verifyRazorpaySignature: () => true,
  },
})

const {
  assertNoUnresolvedCheckoutPayment,
  createCodOrder,
  getCodEligibility,
} = await import('../controllers/customerCommerceController.js')
const { createRazorpayOrder } = await import('../controllers/razorpayController.js')

test('snapshot checkout treats a legacy Payment linked to an AWAITING_PAYMENT Order as unresolved', async () => {
  let whereClause
  const tx = {
    payment: {
      findFirst: async ({ where }) => {
        whereClause = where
        const detectsAwaitingLegacyOrder = where.OR.some((condition) => (
          condition.provider === 'RAZORPAY'
          && condition.order?.is?.status === 'AWAITING_PAYMENT'
        ))
        return detectsAwaitingLegacyOrder ? { id: 77, provider: 'RAZORPAY', status: 'CREATED' } : null
      },
    },
  }

  await assert.rejects(
    assertNoUnresolvedCheckoutPayment(tx, { user: { id: 11 }, store: { id: 22 } }),
    (error) => error.statusCode === 409 && /previous payment attempt is unresolved/.test(error.message),
  )
  assert.ok(whereClause.OR.some((condition) => (
    condition.provider === 'RAZORPAY'
    && condition.order?.is?.status === 'AWAITING_PAYMENT'
  )))
})

const makeState = (price = 100, stock = 5, codEnabled = false) => ({
  nextCartId: 1,
  nextCartItemId: 1,
  nextOrderId: 1,
  nextPaymentId: 1,
  cart: null,
  cartItems: [],
  orders: [],
  payments: [],
  shipments: [],
  stockHistory: [],
  store: { id: 22, codEnabled },
  products: [{
    id: 8,
    storeId: 22,
    slug: 'test-product',
    name: 'Test Product',
    sku: 'TEST-SKU',
    price,
    countInStock: stock,
    status: 'ACTIVE',
    category: null,
    brandRelation: null,
    imagesList: [],
    variants: [{
      id: 18,
      productId: 8,
      sku: 'TEST-VARIANT-SKU',
      size: 'M',
      color: 'Navy',
      colorCode: '#071120',
      priceOverride: null,
      quantityOnHand: stock,
      status: 'ACTIVE',
    }],
  }],
})

const createHarness = (price = 100, stock = 5, codEnabled = true) => {
  let state = makeState(price, stock, codEnabled)
  let transactionTail = Promise.resolve()
  let checkoutLockCalls = 0

  const productForItem = (item) => state.products.find((product) => product.id === item.productId)
  const variantForItem = (item) => productForItem(item)?.variants.find((variant) => variant.id === item.variantId) ?? null
  const cartWithItems = () => ({
    ...state.cart,
    items: state.cartItems.map((item) => ({
      ...item,
      product: productForItem(item),
      variant: variantForItem(item),
    })),
  })
  const paymentMatches = (payment, where = {}) => {
    if (!payment) return false
    for (const field of ['id', 'userId', 'storeId', 'provider', 'idempotencyKey', 'paymentAttemptKey', 'orderId']) {
      if (where[field] !== undefined && payment[field] !== where[field]) return false
    }
    if (where.id?.not !== undefined && payment.id === where.id.not) return false
    if (where.id?.notIn?.includes(payment.id)) return false
    if (where.status !== undefined) {
      const statusMatches = Array.isArray(where.status.in)
        ? where.status.in.includes(payment.status)
        : payment.status === where.status
      if (!statusMatches) return false
    }
    if (where.OR && !where.OR.some((condition) => paymentMatches(payment, condition))) return false
    return true
  }

  const makeTransactionClient = () => ({
    store: {
      findUnique: async ({ where }) => state.store.id === where.id ? structuredClone(state.store) : null,
    },
    $queryRaw: async () => {
      checkoutLockCalls += 1
      return []
    },
    product: {
      findMany: async ({ where }) => state.products.filter((product) => (
        product.storeId === where.storeId
        && product.status === where.status
        && where.slug.in.includes(product.slug)
      )),
      updateMany: async ({ where, data }) => {
        const product = state.products.find((entry) => entry.id === where.id && entry.storeId === where.storeId)
        if (!product || product.countInStock < where.countInStock.gte) return { count: 0 }
        product.countInStock -= data.countInStock.decrement
        return { count: 1 }
      },
    },
    productVariant: {
      updateMany: async ({ where, data }) => {
        const product = state.products.find((entry) => entry.id === where.productId)
        const variant = product?.variants.find((entry) => entry.id === where.id)
        if (!variant || variant.quantityOnHand < where.quantityOnHand.gte) return { count: 0 }
        variant.quantityOnHand -= data.quantityOnHand.decrement
        return { count: 1 }
      },
    },
    cart: {
      upsert: async ({ create }) => {
        if (!state.cart) state.cart = { id: state.nextCartId++, ...create }
        return state.cart
      },
      findUnique: async () => state.cart ? cartWithItems() : null,
    },
    cartItem: {
      deleteMany: async ({ where }) => {
        const before = state.cartItems.length
        state.cartItems = state.cartItems.filter((item) => item.cartId !== where.cartId)
        return { count: before - state.cartItems.length }
      },
      createMany: async ({ data }) => {
        for (const item of data) state.cartItems.push({ id: state.nextCartItemId++, ...item })
        return { count: data.length }
      },
    },
    coupon: { findFirst: async () => null },
    couponProduct: { findMany: async () => [] },
    couponCategory: { findMany: async () => [] },
    couponUsage: {
      count: async () => 0,
      create: async () => {},
    },
    order: {
      findUnique: async ({ where }) => state.orders.find((order) => (
        order.userId === where.userId_storeId_idempotencyKey.userId
        && order.storeId === where.userId_storeId_idempotencyKey.storeId
        && order.idempotencyKey === where.userId_storeId_idempotencyKey.idempotencyKey
      )) ?? null,
      create: async ({ data }) => {
        if (state.orders.some((order) => (
          order.userId === data.userId
          && order.storeId === data.storeId
          && order.idempotencyKey === data.idempotencyKey
        ))) {
          throw Object.assign(new Error('Unique order key conflict'), { code: 'P2002' })
        }
        const order = {
          id: state.nextOrderId++,
          ...data,
          items: data.items.create,
          statusHistory: [data.statusHistory.create],
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        }
        state.orders.push(order)
        return order
      },
    },
    stockHistory: { create: async ({ data }) => state.stockHistory.push(data) },
    payment: {
      findFirst: async ({ where }) => state.payments.find((payment) => paymentMatches(payment, where)) ?? null,
      findUnique: async ({ where }) => {
        const key = where?.userId_storeId_paymentAttemptKey
        return state.payments.find((payment) => payment.userId === key.userId
          && payment.storeId === key.storeId
          && payment.paymentAttemptKey === key.paymentAttemptKey) ?? null
      },
      findMany: async ({ where }) => state.payments.filter((payment) => paymentMatches(payment, where)),
      updateMany: async ({ where, data }) => {
        const payment = state.payments.find((candidate) => paymentMatches(candidate, where))
        if (!payment) return { count: 0 }
        Object.assign(payment, data)
        return { count: 1 }
      },
      create: async ({ data }) => {
        if (state.payments.some((payment) => payment.paymentAttemptKey === data.paymentAttemptKey)) {
          throw Object.assign(new Error('Unique payment attempt conflict'), { code: 'P2002' })
        }
        const payment = { id: state.nextPaymentId++, ...data }
        state.payments.push(payment)
        return payment
      },
    },
    shipment: {
      upsert: async ({ where, create }) => {
        if (failShipmentQueue) throw new Error('Shipment queue failure')
        const existing = state.shipments.find((shipment) => shipment.orderId === where.orderId)
        if (existing) return existing
        const shipment = { id: state.shipments.length + 1, ...create }
        state.shipments.push(shipment)
        return shipment
      },
    },
  })

  return {
    transaction(callback) {
      const current = transactionTail.then(async () => {
        const snapshot = structuredClone(state)
        try {
          return await callback(makeTransactionClient())
        } catch (error) {
          state = snapshot
          throw error
        }
      })
      transactionTail = current.catch(() => {})
      return current
    },
    paymentFindMany: ({ where }) => state.payments.filter((payment) => paymentMatches(payment, where)),
    paymentFindUnique: ({ where }) => {
      const key = where?.userId_storeId_paymentAttemptKey
      return state.payments.find((payment) => payment.userId === key.userId
        && payment.storeId === key.storeId
        && payment.paymentAttemptKey === key.paymentAttemptKey) ?? null
    },
    paymentUpdateMany: ({ where, data }) => {
      const payment = state.payments.find((candidate) => paymentMatches(candidate, where))
      if (!payment) return { count: 0 }
      Object.assign(payment, data)
      return { count: 1 }
    },
    get state() {
      return state
    },
    get checkoutLockCalls() {
      return checkoutLockCalls
    },
  }
}

const shippingAddress = {
  name: 'Test Recipient',
  phone: '+91 9876543210',
  email: 'recipient@example.test',
  line1: '1 Test Street',
  line2: null,
  city: 'Mumbai',
  state: 'Maharashtra',
  postalCode: '400001',
  country: 'India',
}

const makeRequest = ({ idempotencyKey = 'cod-test-key', quantity = 1 } = {}) => ({
  user: { id: 11 },
  store: { id: 22 },
  body: {
    idempotencyKey,
    items: [{ slug: 'test-product', size: 'M', color: '#071120', quantity }],
    totalPrice: 0,
    amount: 0,
    shippingAddress: structuredClone(shippingAddress),
    billingAddress: structuredClone(shippingAddress),
  },
  get: () => null,
})

const makeRazorpayCheckoutSnapshot = (idempotencyKey) => ({
  version: 1,
  total: 600,
  currency: 'INR',
  items: [{ productId: 8, variantId: 18, quantity: 1 }],
  shippingAddress: JSON.stringify(shippingAddress),
  billingAddress: JSON.stringify(shippingAddress),
  coupon: null,
  requestContextFingerprint: crypto.createHash('sha256')
    .update(JSON.stringify({ userId: 11, storeId: 22, idempotencyKey }))
    .digest('hex'),
})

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

const makeRazorpayRequest = (idempotencyKey = 'cod-test-key') => ({
  user: { id: 11 },
  store: { id: 22 },
  body: {
    idempotencyKey,
    paymentAttemptKey: 'razorpay-concurrent-attempt',
    expectedCart: [{ productId: 8, variantId: 18, quantity: 1 }],
    shippingAddress: structuredClone(shippingAddress),
    billingAddress: structuredClone(shippingAddress),
  },
})

const invoke = async (handler, request) => {
  const response = makeResponse()
  let nextError = null
  await handler(request, response, (error) => { nextError = error })
  return { response, nextError }
}

test('server quote accepts ₹49,999.99 and rejects ₹50,000 using database prices', async (t) => {
  for (const [price, eligible] of [[49_999.99, true], [50_000, false]]) {
    await t.test(String(price), async () => {
      activeHarness = createHarness(price)
      const { response, nextError } = await invoke(getCodEligibility, makeRequest())
      assert.equal(nextError, null)
      assert.equal(response.statusCode, 200)
      assert.equal(response.body.total, price)
      assert.equal(response.body.eligible, eligible)
      assert.equal(activeHarness.state.orders.length, 0)
      assert.equal(activeHarness.state.cart, null)
    })
  }
})

test('COD is disabled by default and eligibility reports it unavailable', async () => {
  activeHarness = createHarness(100, 5, false)
  assert.equal(activeHarness.state.store.codEnabled, false)

  const { response, nextError } = await invoke(getCodEligibility, makeRequest())
  assert.equal(nextError, null)
  assert.equal(response.body.eligible, false)
  assert.equal(response.body.reason, 'Cash on Delivery is currently unavailable')
})

test('disabled COD order requests are rejected without mutating checkout records or inventory', async () => {
  activeHarness = createHarness(100, 5, false)
  const before = structuredClone(activeHarness.state)

  const { response, nextError } = await invoke(createCodOrder, makeRequest())
  assert.equal(nextError, null)
  assert.equal(response.statusCode, 409)
  assert.equal(response.body.message, 'Cash on Delivery is currently unavailable')
  assert.deepEqual(activeHarness.state, before)
})

test('Razorpay order creation remains available in either COD state', async (t) => {
  for (const codEnabled of [false, true]) {
    await t.test(`COD ${codEnabled ? 'enabled' : 'disabled'}`, async () => {
      activeHarness = createHarness(100, 5, codEnabled)
      activeHarness.state.cart = { id: 1, userId: 11, storeId: 22 }
      activeHarness.state.cartItems = [{
        id: 1,
        cartId: 1,
        productId: 8,
        variantId: 18,
        quantity: 1,
      }]
      const response = makeResponse()
      let nextError = null

      await createRazorpayOrder(
        makeRazorpayRequest(`razorpay-cod-${codEnabled}`),
        response,
        (error) => { nextError = error },
      )

      assert.equal(nextError, null)
      assert.equal(response.statusCode, 201)
      assert.equal(activeHarness.state.store.codEnabled, codEnabled)
      assert.equal(activeHarness.state.payments[0].provider, 'RAZORPAY')
    })
  }
})

test('rejects a client total bypass and rolls back cart, order, stock, payment, and shipment changes', async () => {
  activeHarness = createHarness(25_000, 2)
  const { response, nextError } = await invoke(createCodOrder, makeRequest({ quantity: 2 }))
  assert.equal(nextError, null)
  assert.equal(response.statusCode, 400)
  assert.match(response.body.message, /below ₹50,000/)
  assert.equal(activeHarness.state.orders.length, 0)
  assert.equal(activeHarness.state.payments.length, 0)
  assert.equal(activeHarness.state.shipments.length, 0)
  assert.equal(activeHarness.state.cart, null)
  assert.equal(activeHarness.state.products[0].variants[0].quantityOnHand, 2)
})

test('persists an order with a server-computed total of ₹49,999.99', async () => {
  activeHarness = createHarness(49_999.99, 2)
  const { response, nextError } = await invoke(createCodOrder, makeRequest())
  assert.equal(nextError, null)
  assert.equal(response.statusCode, 201)
  assert.equal(response.body.amount, 49_999.99)
  assert.equal(activeHarness.state.payments[0].status, 'PENDING_COLLECTION')
  assert.equal(activeHarness.state.orders.length, 1)
  assert.equal(activeHarness.state.shipments.length, 1)
})

test('persists an unpaid COD order and queues its shipment atomically', async () => {
  activeHarness = createHarness(100, 2)
  const { response, nextError } = await invoke(createCodOrder, makeRequest())
  assert.equal(nextError, null)
  assert.equal(response.statusCode, 201)
  assert.equal(response.body.success, true)
  assert.equal(response.body.paymentStatus, 'PENDING_COLLECTION')
  assert.equal(response.body.amount, 600)
  assert.equal(activeHarness.state.orders.length, 1)
  assert.equal(activeHarness.state.payments.length, 1)
  assert.deepEqual(activeHarness.state.payments[0], {
    id: 1,
    userId: 11,
    storeId: 22,
    orderId: 1,
    provider: 'COD',
    status: 'PENDING_COLLECTION',
    amount: 600,
    currency: 'INR',
    idempotencyKey: 'cod-test-key',
    paymentAttemptKey: 'cod_cod-test-key',
    checkoutSnapshot: {
      version: 1,
      type: 'COD',
      requestFingerprint: activeHarness.state.payments[0].checkoutSnapshot.requestFingerprint,
    },
  })
  assert.equal(activeHarness.state.products[0].variants[0].quantityOnHand, 1)
  assert.deepEqual(activeHarness.state.shipments, [{ id: 1, orderId: 1 }])
})

test('same-key replays and concurrent requests create one order, payment, and shipment', async () => {
  activeHarness = createHarness(100, 3)
  const [first, concurrent] = await Promise.all([
    invoke(createCodOrder, makeRequest()),
    invoke(createCodOrder, makeRequest()),
  ])
  assert.equal(first.response.statusCode, 201)
  assert.equal(concurrent.response.statusCode, 200)
  assert.equal(first.response.body.orderId, concurrent.response.body.orderId)
  assert.equal(activeHarness.state.orders.length, 1)
  assert.equal(activeHarness.state.payments.length, 1)
  assert.equal(activeHarness.state.shipments.length, 1)
  const replay = await invoke(createCodOrder, makeRequest())
  assert.equal(replay.response.statusCode, 200)
  assert.equal(activeHarness.state.orders.length, 1)
})

test('a valid COD replay remains available after COD is disabled and leaves the saved order unchanged', async () => {
  activeHarness = createHarness(100, 3, true)
  const created = await invoke(createCodOrder, makeRequest())
  assert.equal(created.response.statusCode, 201)
  activeHarness.state.store.codEnabled = false
  const before = structuredClone(activeHarness.state)

  const replay = await invoke(createCodOrder, makeRequest())
  assert.equal(replay.response.statusCode, 200)
  assert.equal(replay.response.body.orderId, created.response.body.orderId)
  assert.deepEqual(activeHarness.state, before)
})

test('allows COD after provider reconciliation confirms no Razorpay payment and keeps the Razorpay reference', async () => {
  activeHarness = createHarness(100, 3)
  providerPaymentsForCod = []
  providerLookupError = null
  providerLookupCalls = 0
  const razorpayPayment = {
    id: 44,
    userId: 11,
    storeId: 22,
    provider: 'RAZORPAY',
    status: 'CREATED',
    amount: 600,
    currency: 'INR',
    providerOrderId: 'order_existing',
    providerPaymentId: null,
    idempotencyKey: 'cod-test-key',
    paymentAttemptKey: 'razorpay-existing-attempt',
    orderId: null,
    checkoutSnapshot: makeRazorpayCheckoutSnapshot('cod-test-key'),
  }
  activeHarness.state.payments.push(razorpayPayment)

  const { response, nextError } = await invoke(createCodOrder, makeRequest())

  assert.equal(nextError, null)
  assert.equal(response.statusCode, 201, response.body?.message)
  assert.equal(providerLookupCalls, 1)
  assert.equal(activeHarness.state.payments.length, 2)
  assert.equal(activeHarness.state.payments[0].providerOrderId, 'order_existing')
  assert.equal(activeHarness.state.payments[0].status, 'CREATED')
  assert.equal(activeHarness.state.payments[1].provider, 'COD')
  assert.equal(activeHarness.state.orders.length, 1)
  assert.equal(activeHarness.state.products[0].variants[0].quantityOnHand, 2)

  const replay = await invoke(createCodOrder, makeRequest())
  assert.equal(replay.response.statusCode, 200)
  assert.equal(providerLookupCalls, 1)
  assert.equal(activeHarness.state.orders.length, 1)
  assert.equal(activeHarness.state.products[0].variants[0].quantityOnHand, 2)
})

test('blocks COD for interrupted Razorpay creation, authorization, capture, or unknown provider state', async (t) => {
  const cases = [
    { name: 'interrupted order creation', providerOrderId: null, status: 'CREATED' },
    { name: 'known authorization', providerOrderId: 'order_existing', status: 'AUTHORIZED' },
    { name: 'known capture', providerOrderId: 'order_existing', status: 'CAPTURED' },
    {
      name: 'provider authorization not yet saved locally',
      providerOrderId: 'order_existing',
      status: 'CREATED',
      providerPayments: [{
        id: 'pay_pending',
        orderId: 'order_existing',
        amount: 600,
        currency: 'INR',
        status: 'authorized',
      }],
    },
  ]
  for (const item of cases) {
    await t.test(item.name, async () => {
      activeHarness = createHarness(100, 3)
      providerPaymentsForCod = item.providerPayments ?? []
      providerLookupError = null
      activeHarness.state.payments.push({
        id: 44,
        userId: 11,
        storeId: 22,
        provider: 'RAZORPAY',
        status: item.status,
        amount: 600,
        currency: 'INR',
        providerOrderId: item.providerOrderId,
        providerPaymentId: null,
        idempotencyKey: 'cod-test-key',
        paymentAttemptKey: 'razorpay-existing-attempt',
        orderId: null,
      })

      const { response, nextError } = await invoke(createCodOrder, makeRequest())

      assert.equal(nextError, null)
      assert.equal(response.statusCode, 409)
      assert.equal(activeHarness.state.orders.length, 0)
      assert.equal(activeHarness.state.payments.length, 1)
      assert.equal(activeHarness.state.products[0].variants[0].quantityOnHand, 3)
    })
  }
})

test('serializes concurrent COD and Razorpay attempts so at most one checkout wins', async () => {
  activeHarness = createHarness(100, 3)
  providerPaymentsForCod = []
  providerLookupError = null
  const codResultPromise = invoke(createCodOrder, makeRequest())
  const response = makeResponse()
  let razorpayError = null
  const razorpayResultPromise = createRazorpayOrder(makeRazorpayRequest(), response, (error) => {
    razorpayError = error
  })

  const [codResult] = await Promise.all([codResultPromise, razorpayResultPromise])
  const codWon = codResult.response.statusCode === 201
  const razorpayWon = response.statusCode === 201
  assert.notEqual(codWon, razorpayWon)
  assert.equal(codResult.nextError, null)
  assert.equal(razorpayError?.statusCode === 409 || response.statusCode === 201, true)
  assert.equal(activeHarness.state.orders.length, codWon ? 1 : 0)
  assert.equal(activeHarness.state.products[0].variants[0].quantityOnHand, codWon ? 2 : 3)
  assert.equal(activeHarness.state.payments.length, 1)
})

test('rejects reusing a COD idempotency key with changed cart data', async () => {
  activeHarness = createHarness(100, 5)
  await invoke(createCodOrder, makeRequest())
  const changedRequest = makeRequest({ idempotencyKey: 'cod-test-key', quantity: 2 })
  const { response, nextError } = await invoke(createCodOrder, changedRequest)
  assert.equal(nextError, null)
  assert.equal(response.statusCode, 409)
  assert.equal(activeHarness.state.orders.length, 1)
  assert.equal(activeHarness.state.payments.length, 1)
})

test('does not switch from an unresolved Razorpay attempt to COD', async () => {
  activeHarness = createHarness(100, 5)
  activeHarness.state.payments.push({
    id: 4,
    userId: 11,
    storeId: 22,
    provider: 'RAZORPAY',
    status: 'CREATED',
    idempotencyKey: 'another-checkout-key',
    paymentAttemptKey: 'razorpay-attempt',
    orderId: null,
  })
  const { response, nextError } = await invoke(createCodOrder, makeRequest())
  assert.equal(nextError, null)
  assert.equal(response.statusCode, 409)
  assert.equal(activeHarness.state.orders.length, 0)
  assert.equal(activeHarness.state.payments.length, 1)
  assert.equal(activeHarness.state.shipments.length, 0)
})

test('blocks concurrent COD checkouts with different idempotency keys', async () => {
  activeHarness = createHarness(100, 5)
  const [first, concurrent] = await Promise.all([
    invoke(createCodOrder, makeRequest({ idempotencyKey: 'cod-first-session' })),
    invoke(createCodOrder, makeRequest({ idempotencyKey: 'cod-second-session' })),
  ])
  assert.equal(first.response.statusCode, 201)
  assert.equal(concurrent.response.statusCode, 409)
  assert.match(concurrent.response.body.message, /previous payment attempt is unresolved/)
  assert.equal(activeHarness.checkoutLockCalls, 2)
  assert.equal(activeHarness.state.orders.length, 1)
  assert.equal(activeHarness.state.payments.length, 1)
})

test('allows another COD checkout after collection is terminally completed', async () => {
  activeHarness = createHarness(100, 5)
  activeHarness.state.payments.push({
    id: 8,
    userId: 11,
    storeId: 22,
    provider: 'COD',
    status: 'COD_COLLECTED',
    idempotencyKey: 'completed-checkout',
    paymentAttemptKey: 'cod_completed-checkout',
    orderId: 7,
  })
  const { response, nextError } = await invoke(
    createCodOrder,
    makeRequest({ idempotencyKey: 'next-checkout' }),
  )
  assert.equal(nextError, null)
  assert.equal(response.statusCode, 201)
  assert.equal(activeHarness.state.orders.length, 1)
  assert.equal(activeHarness.state.payments.at(-1).status, 'PENDING_COLLECTION')
})

test('rejects unavailable options, missing shipment SKU, and invalid address details', async (t) => {
  await t.test('unavailable variant', async () => {
    activeHarness = createHarness()
    const request = makeRequest()
    request.body.items[0].size = 'XXL'
    const { response, nextError } = await invoke(createCodOrder, request)
    assert.equal(nextError, null)
    assert.equal(response.statusCode, 409)
    assert.equal(activeHarness.state.orders.length, 0)
  })

  await t.test('missing SKU', async () => {
    activeHarness = createHarness()
    activeHarness.state.products[0].sku = null
    activeHarness.state.products[0].variants[0].sku = null
    const { response, nextError } = await invoke(createCodOrder, makeRequest())
    assert.equal(nextError, null)
    assert.equal(response.statusCode, 409)
    assert.equal(activeHarness.state.orders.length, 0)
  })

  await t.test('invalid recipient contact', async () => {
    activeHarness = createHarness()
    const request = makeRequest()
    request.body.shippingAddress.phone = '123'
    const { response, nextError } = await invoke(createCodOrder, request)
    assert.equal(nextError, null)
    assert.equal(response.statusCode, 400)
    assert.equal(activeHarness.state.orders.length, 0)
  })
})

test('shipment queue failure rolls back the COD order, payment, and inventory decrement', async () => {
  activeHarness = createHarness(100, 2)
  failShipmentQueue = true
  try {
    const { response, nextError } = await invoke(createCodOrder, makeRequest())
    assert.ok(nextError)
    assert.equal(activeHarness.state.orders.length, 0)
    assert.equal(activeHarness.state.payments.length, 0)
    assert.equal(activeHarness.state.shipments.length, 0)
    assert.equal(activeHarness.state.products[0].variants[0].quantityOnHand, 2)
    assert.equal(activeHarness.state.cart, null)
  } finally {
    failShipmentQueue = false
  }
})

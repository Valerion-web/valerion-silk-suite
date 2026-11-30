import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

const prismaStub = {}
mock.module(new URL('../lib/prisma.js', import.meta.url).href, {
  defaultExport: prismaStub,
  namedExports: { prisma: prismaStub },
})
mock.module(new URL('../services/customerOrderTracking.js', import.meta.url).href, {
  namedExports: { createOrderTrackingHandler: () => async () => {} },
})

const { finalizeAwaitingPaymentOrder } = await import('../controllers/customerCommerceController.js')

const initialState = () => ({
  order: {
    id: 44,
    userId: 11,
    storeId: 22,
    status: 'AWAITING_PAYMENT',
    totalPrice: 23,
    currency: 'INR',
    couponId: 7,
    couponCode: 'LEGACY5',
    discountAmount: 5,
    items: [
      {
        productId: 8,
        variantId: 18,
        quantity: 1,
        price: 18,
        product: { id: 8, storeId: 22, status: 'ACTIVE', countInStock: 5 },
        variant: { id: 18, productId: 8, status: 'ACTIVE', quantityOnHand: 3 },
      },
      {
        productId: 9,
        variantId: null,
        quantity: 1,
        price: 5,
        product: { id: 9, storeId: 22, status: 'ACTIVE', countInStock: 4 },
        variant: null,
      },
    ],
  },
  coupon: { id: 7, storeId: 22, code: 'LEGACY5', usageLimit: 10, usageCount: 2, userUsageLimit: 2 },
  couponUsages: [],
  stockHistory: [],
  statusHistory: [],
  cartDeletionQueries: [],
  failurePoint: null,
})

const payment = {
  orderId: 44,
  userId: 11,
  storeId: 22,
  provider: 'RAZORPAY',
  amount: 23,
  currency: 'INR',
}

const makeDatabase = (initial = initialState()) => {
  let state = structuredClone(initial)
  let transactionTail = Promise.resolve()
  const maybeFail = (point) => {
    if (state.failurePoint === point) throw new Error(`Injected failure at ${point}`)
  }
  const tx = {
    order: {
      findFirst: async ({ where }) => (
        state.order.id === where.id
        && state.order.userId === where.userId
        && state.order.storeId === where.storeId
          ? structuredClone(state.order)
          : null
      ),
      updateMany: async ({ where, data }) => {
        if (state.order.id !== where.id || state.order.status !== where.status
          || state.order.userId !== where.userId || state.order.storeId !== where.storeId) return { count: 0 }
        Object.assign(state.order, data)
        return { count: 1 }
      },
    },
    productVariant: {
      updateMany: async ({ where, data }) => {
        const item = state.order.items.find((line) => line.variantId === where.id)
        if (!item || item.variant.productId !== where.productId
          || item.variant.status !== where.status
          || item.variant.quantityOnHand < where.quantityOnHand.gte) return { count: 0 }
        item.variant.quantityOnHand -= data.quantityOnHand.decrement
        return { count: 1 }
      },
    },
    product: {
      updateMany: async ({ where, data }) => {
        const item = state.order.items.find((line) => line.productId === where.id && line.variantId === null)
        if (!item || item.product.storeId !== where.storeId || item.product.status !== where.status
          || item.product.countInStock < where.countInStock.gte) return { count: 0 }
        item.product.countInStock -= data.countInStock.decrement
        return { count: 1 }
      },
    },
    stockHistory: {
      create: async ({ data }) => {
        state.stockHistory.push(structuredClone(data))
        return data
      },
    },
    cartItem: {
      deleteMany: async ({ where }) => {
        state.cartDeletionQueries.push(structuredClone(where))
        return { count: 2 }
      },
    },
    coupon: {
      findFirst: async ({ where }) => (
        state.coupon.id === where.id && state.coupon.storeId === where.storeId
          ? { ...state.coupon }
          : null
      ),
      updateMany: async ({ where, data }) => {
        if (state.coupon.id !== where.id || state.coupon.storeId !== where.storeId
          || (where.usageCount?.lt !== undefined && state.coupon.usageCount >= where.usageCount.lt)) {
          return { count: 0 }
        }
        state.coupon.usageCount += data.usageCount.increment
        return { count: 1 }
      },
    },
    couponUsage: {
      findUnique: async ({ where }) => state.couponUsages.find((usage) => (
        usage.couponId === where.couponId_userId_orderId.couponId
        && usage.userId === where.couponId_userId_orderId.userId
        && usage.orderId === where.couponId_userId_orderId.orderId
      )) ?? null,
      count: async ({ where }) => state.couponUsages.filter((usage) => (
        usage.couponId === where.couponId && usage.userId === where.userId
      )).length,
      create: async ({ data }) => {
        maybeFail('couponUsage.create')
        state.couponUsages.push(structuredClone(data))
        return data
      },
    },
    orderStatusHistory: {
      create: async ({ data }) => {
        state.statusHistory.push(structuredClone(data))
        return data
      },
    },
  }
  return {
    read: () => structuredClone(state),
    transaction: (callback) => {
      const current = transactionTail.then(async () => {
        const snapshot = structuredClone(state)
        try {
          return await callback(tx)
        } catch (error) {
          state = snapshot
          throw error
        }
      })
      transactionTail = current.catch(() => {})
      return current
    },
  }
}

const finalize = (database, paymentData = payment) => database.transaction((tx) => (
  finalizeAwaitingPaymentOrder(tx, {
    orderId: paymentData.orderId,
    userId: paymentData.userId,
    storeId: paymentData.storeId,
    payment: paymentData,
  })
))

test('finalizes a legacy Order using its saved items and coupon in one transaction', async () => {
  const database = makeDatabase()

  const result = await finalize(database)
  const state = database.read()

  assert.equal(result.finalized, true)
  assert.equal(result.order.status, 'PLACED')
  assert.equal(state.order.status, 'PLACED')
  assert.equal(state.order.items[0].variant.quantityOnHand, 2)
  assert.equal(state.order.items[1].product.countInStock, 3)
  assert.equal(state.stockHistory.length, 2)
  assert.deepEqual(state.stockHistory.map(({ productId, variantId, change, referenceId }) => ({
    productId, variantId, change, referenceId,
  })), [
    { productId: 8, variantId: 18, change: -1, referenceId: '44' },
    { productId: 9, variantId: null, change: -1, referenceId: '44' },
  ])
  assert.equal(state.cartDeletionQueries.length, 1)
  assert.deepEqual(state.cartDeletionQueries[0].OR, [
    { productId: 8, variantId: 18, quantity: 1 },
    { productId: 9, variantId: null, quantity: 1 },
  ])
  assert.equal(state.coupon.usageCount, 3)
  assert.deepEqual(state.couponUsages, [{
    couponId: 7,
    userId: 11,
    orderId: 44,
    amountDiscounted: 5,
  }])
  assert.deepEqual(state.statusHistory, [{
    orderId: 44,
    status: 'PLACED',
    note: 'Order placed by customer',
    changedById: 11,
  }])
})

test('repeat and concurrent finalization retries apply legacy side effects once', async () => {
  const database = makeDatabase()

  const [first, concurrentRetry] = await Promise.all([finalize(database), finalize(database)])
  const repeated = await finalize(database)
  const state = database.read()

  assert.equal([first, concurrentRetry].filter((result) => result.finalized).length, 1)
  assert.equal(repeated.finalized, false)
  assert.equal(state.stockHistory.length, 2)
  assert.equal(state.cartDeletionQueries.length, 1)
  assert.equal(state.coupon.usageCount, 3)
  assert.equal(state.couponUsages.length, 1)
  assert.equal(state.statusHistory.length, 1)
})

test('failed legacy finalization rolls back all side effects', async () => {
  const initial = initialState()
  initial.failurePoint = 'couponUsage.create'
  const database = makeDatabase(initial)

  await assert.rejects(finalize(database), /Injected failure/)
  assert.deepEqual(database.read(), initial)
})

test('does not finalize an Order whose persisted amount differs from its Payment', async () => {
  const database = makeDatabase()

  await assert.rejects(finalize(database, { ...payment, amount: 24 }), {
    statusCode: 409,
  })
  assert.deepEqual(database.read(), initialState())
})

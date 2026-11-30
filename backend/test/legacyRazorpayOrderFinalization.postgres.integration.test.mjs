import assert from 'node:assert/strict'
import crypto, { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'

const expectedDatabase = 'haston_shiprocket_feature_test'
const expectedUser = 'haston_shiprocket_test_runner'
const expectedPostgresPort = '55433'
const expectedPostgresVersion = '14.24'
const fixturePrefix = `pg-legacy-razorpay-${randomUUID()}`
const testRazorpayKeySecret = 'legacy-razorpay-finalization-test-secret'
const razorpayOrderId = `order_${randomUUID().replaceAll('-', '')}`
const razorpayPaymentId = `pay_${randomUUID().replaceAll('-', '')}`
const razorpaySignature = crypto
  .createHmac('sha256', testRazorpayKeySecret)
  .update(`${razorpayOrderId}|${razorpayPaymentId}`)
  .digest('hex')

const fixtureIds = {
  tenant: [],
  store: [],
  user: [],
  product: [],
  cart: [],
  coupon: [],
  order: [],
  payment: [],
  shipment: [],
}

let prisma
let controllerPrisma
let testStoreId
let testUserId
let productId
let cartId
let couponId
let orderId
let paymentId
let verifyRazorpayPayment
let databaseVerified = false
const originalDatabaseUrl = process.env.DATABASE_URL
const originalRazorpayKeySecret = process.env.RAZORPAY_KEY_SECRET

const ensureLoopbackDatabaseUrl = (connectionString) => {
  let url
  try {
    url = new URL(connectionString)
  } catch {
    throw new Error('TEST_DATABASE_URL must be a valid PostgreSQL connection URL')
  }

  let username
  try {
    username = decodeURIComponent(url.username)
  } catch {
    username = ''
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol)
    || url.hostname.toLowerCase().replace(/^\[|\]$/g, '') !== '127.0.0.1'
    || url.port !== expectedPostgresPort
    || username !== expectedUser
  ) {
    throw new Error('TEST_DATABASE_URL must target the configured isolated PostgreSQL endpoint and user')
  }
  if (url.pathname.slice(1) !== expectedDatabase) {
    throw new Error('TEST_DATABASE_URL must target the configured isolated test database')
  }
  return connectionString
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

const invokeVerification = async () => {
  const response = makeResponse()
  await verifyRazorpayPayment({
    user: { id: testUserId },
    store: { id: testStoreId },
    body: {
      paymentId,
      razorpay_payment_id: razorpayPaymentId,
      razorpay_order_id: razorpayOrderId,
      razorpay_signature: razorpaySignature,
    },
  }, response)
  return response
}

before(async () => {
  const connectionString = process.env.TEST_DATABASE_URL
  if (!connectionString) {
    throw new Error('TEST_DATABASE_URL is required; DATABASE_URL is not used')
  }
  ensureLoopbackDatabaseUrl(connectionString)

  process.env.DATABASE_URL = connectionString
  process.env.RAZORPAY_KEY_SECRET = testRazorpayKeySecret

  prisma = new PrismaClient({ adapter: new PrismaPg(connectionString) })
  try {
    await prisma.$connect()
    const identities = await prisma.$queryRaw`
      SELECT
        current_database() AS database_name,
        current_user AS database_user,
        current_setting('server_version') AS server_version
    `
    const identity = identities[0]
    assert.equal(identity.database_name, expectedDatabase, 'Unexpected test database')
    assert.equal(identity.database_user, expectedUser, 'Unexpected test database user')
    assert.equal(identity.server_version.split(' ')[0], expectedPostgresVersion, 'Unexpected PostgreSQL version')
    databaseVerified = true
  } catch {
    await prisma.$disconnect()
    prisma = null
    throw new Error('Could not verify the PostgreSQL test database identity')
  }

  const controllerModule = await import('../controllers/razorpayController.js')
  const prismaModule = await import('../lib/prisma.js')
  verifyRazorpayPayment = controllerModule.verifyRazorpayPayment
  controllerPrisma = prismaModule.default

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
  testStoreId = store.id

  const user = await prisma.user.create({
    data: {
      storeId: store.id,
      email: `${fixturePrefix}@integration.invalid`,
      name: `${fixturePrefix} user`,
      password: 'integration-fixture-not-a-login',
    },
  })
  fixtureIds.user.push(user.id)
  testUserId = user.id

  const product = await prisma.product.create({
    data: {
      storeId: store.id,
      name: `${fixturePrefix} product`,
      slug: `${fixturePrefix}-product`,
      price: 25,
      countInStock: 10,
    },
  })
  fixtureIds.product.push(product.id)
  productId = product.id

  const cart = await prisma.cart.create({
    data: { userId: user.id, storeId: store.id },
  })
  fixtureIds.cart.push(cart.id)
  cartId = cart.id

  await prisma.cartItem.create({
    data: { cartId: cart.id, productId: product.id, quantity: 1 },
  })

  const coupon = await prisma.coupon.create({
    data: {
      storeId: store.id,
      code: `${fixturePrefix}-coupon`,
      discountType: 'FIXED',
      value: 5,
      usageLimit: 10,
      userUsageLimit: 2,
    },
  })
  fixtureIds.coupon.push(coupon.id)
  couponId = coupon.id

  const order = await prisma.order.create({
    data: {
      userId: user.id,
      storeId: store.id,
      status: 'AWAITING_PAYMENT',
      totalPrice: 20,
      currency: 'INR',
      couponId: coupon.id,
      couponCode: coupon.code,
      discountAmount: 5,
      subtotalBeforeDiscount: 25,
      shippingCost: 0,
      shippingAddress: '{}',
      billingAddress: '{}',
      idempotencyKey: `${fixturePrefix}-checkout`,
      statusHistory: {
        create: {
          status: 'AWAITING_PAYMENT',
          note: 'Legacy payment pending',
          changedById: user.id,
        },
      },
      items: {
        create: {
          productId: product.id,
          quantity: 1,
          price: 25,
        },
      },
    },
  })
  fixtureIds.order.push(order.id)
  orderId = order.id

  const payment = await prisma.payment.create({
    data: {
      orderId: order.id,
      userId: user.id,
      storeId: store.id,
      provider: 'RAZORPAY',
      providerOrderId: razorpayOrderId,
      amount: 20,
      currency: 'INR',
      status: 'CREATED',
      idempotencyKey: `${fixturePrefix}-checkout`,
      paymentAttemptKey: `${fixturePrefix}-attempt`,
      checkoutSnapshot: null,
    },
  })
  fixtureIds.payment.push(payment.id)
  paymentId = payment.id
})

after(async () => {
  try {
    if (prisma && databaseVerified) {
      await prisma.$transaction(async (transaction) => {
        if (fixtureIds.order.length) {
          await transaction.couponUsage.deleteMany({ where: { orderId: { in: fixtureIds.order } } })
          await transaction.orderStatusHistory.deleteMany({ where: { orderId: { in: fixtureIds.order } } })
          await transaction.orderItem.deleteMany({ where: { orderId: { in: fixtureIds.order } } })
        }
        if (fixtureIds.payment.length) {
          await transaction.paymentRefund.deleteMany({ where: { paymentId: { in: fixtureIds.payment } } })
          await transaction.paymentWebhookEvent.deleteMany({ where: { paymentId: { in: fixtureIds.payment } } })
          await transaction.payment.deleteMany({ where: { id: { in: fixtureIds.payment } } })
        }
        if (fixtureIds.order.length) {
          await transaction.shipment.deleteMany({ where: { orderId: { in: fixtureIds.order } } })
          await transaction.order.deleteMany({ where: { id: { in: fixtureIds.order } } })
        }
        if (fixtureIds.product.length) {
          await transaction.stockHistory.deleteMany({ where: { productId: { in: fixtureIds.product } } })
        }
        if (fixtureIds.cart.length) {
          await transaction.cartItem.deleteMany({ where: { cartId: { in: fixtureIds.cart } } })
          await transaction.cart.deleteMany({ where: { id: { in: fixtureIds.cart } } })
        }
        if (fixtureIds.coupon.length) {
          await transaction.coupon.deleteMany({ where: { id: { in: fixtureIds.coupon } } })
        }
        if (fixtureIds.product.length) {
          await transaction.product.deleteMany({ where: { id: { in: fixtureIds.product } } })
        }
        if (fixtureIds.user.length) {
          await transaction.user.deleteMany({ where: { id: { in: fixtureIds.user } } })
        }
        if (fixtureIds.store.length) {
          await transaction.store.deleteMany({ where: { id: { in: fixtureIds.store } } })
        }
        if (fixtureIds.tenant.length) {
          await transaction.tenant.deleteMany({ where: { id: { in: fixtureIds.tenant } } })
        }
      })
    }
  } catch {
    throw new Error(`Fixture cleanup failed; exact fixture identifiers: ${JSON.stringify(fixtureIds)}`)
  } finally {
    if (controllerPrisma && controllerPrisma !== prisma) await controllerPrisma.$disconnect()
    if (prisma) await prisma.$disconnect()
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = originalDatabaseUrl
    if (originalRazorpayKeySecret === undefined) delete process.env.RAZORPAY_KEY_SECRET
    else process.env.RAZORPAY_KEY_SECRET = originalRazorpayKeySecret
  }
})

test('concurrent verification finalizes a legacy Razorpay Order exactly once', async () => {
  const responses = await Promise.all([invokeVerification(), invokeVerification()])

  const sanitizedResponses = responses.map(({ statusCode, body }) => ({
    statusCode,
    body: body && {
      ...body,
      ...(body.orderId === undefined ? {} : { orderId: '[redacted]' }),
    },
  }))

  assert.deepEqual(
    responses.map((response) => response.statusCode).sort(),
    [200, 409],
    `Expected one successful verification and one retryable conflict: ${JSON.stringify(sanitizedResponses)}`,
  )
  for (const response of responses) {
    assert.ok(
      [200, 409].includes(response.statusCode),
      `Unexpected concurrent verification responses: ${JSON.stringify(sanitizedResponses)}`,
    )
    if (response.statusCode === 200) {
      assert.deepEqual(response.body, {
        success: true,
        orderId,
        paymentStatus: 'AUTHORIZED',
      })
    } else {
      assert.equal(response.body?.message, 'Order finalization is in progress; retry verification')
    }
  }

  const [order, payment, product, cartItems, coupon, couponUsages, placedHistory, shipment, saleHistory] = await Promise.all([
    prisma.order.findUnique({ where: { id: orderId } }),
    prisma.payment.findUnique({ where: { id: paymentId } }),
    prisma.product.findUnique({ where: { id: productId } }),
    prisma.cartItem.findMany({ where: { cartId, productId } }),
    prisma.coupon.findUnique({ where: { id: couponId } }),
    prisma.couponUsage.findMany({ where: { couponId, userId: testUserId, orderId } }),
    prisma.orderStatusHistory.findMany({ where: { orderId, status: 'PLACED' } }),
    prisma.shipment.findUnique({ where: { orderId } }),
    prisma.stockHistory.findMany({ where: { productId, referenceId: String(orderId), mode: 'SALE' } }),
  ])

  assert.equal(order.status, 'PLACED')
  assert.equal(payment.status, 'AUTHORIZED')
  assert.equal(payment.providerPaymentId, razorpayPaymentId)
  assert.equal(product.countInStock, 9)
  assert.deepEqual(cartItems, [])
  assert.equal(coupon.usageCount, 1)
  assert.equal(couponUsages.length, 1)
  assert.equal(placedHistory.length, 1)
  assert.ok(shipment, 'A durable shipment queue row must exist')
  assert.equal(await prisma.shipment.count({ where: { orderId } }), 1)
  assert.equal(saleHistory.length, 1)
})

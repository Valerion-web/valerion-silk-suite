import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

const createLegacyRazorpayOrder = async () => {}
const createRazorpayOrder = async () => {}
const verifyRazorpayPayment = async () => {}
const getRazorpayPaymentStatus = async () => {}
const middleware = (_req, _res, next) => next()

mock.module(new URL('../controllers/razorpayController.js', import.meta.url).href, {
  namedExports: {
    createLegacyRazorpayOrder,
    createRazorpayOrder,
    verifyRazorpayPayment,
  },
})
mock.module(new URL('../controllers/razorpayPaymentStatusController.js', import.meta.url).href, {
  namedExports: { getRazorpayPaymentStatus },
})
mock.module(new URL('../middleware/authMiddleware.js', import.meta.url).href, {
  namedExports: { protectCustomer: middleware },
})
mock.module(new URL('../middleware/storeMiddleware.js', import.meta.url).href, {
  namedExports: { requireConcreteStore: middleware },
})

const router = (await import('../routes/razorpayRoutes.js')).default

test('keeps legacy Razorpay routes and exposes snapshot checkout at versioned routes', () => {
  const handlersByPath = new Map(router.stack
    .filter((layer) => layer.route)
    .map((layer) => [layer.route.path, layer.route.stack[0].handle]))

  assert.equal(handlersByPath.get('/order'), createLegacyRazorpayOrder)
  assert.equal(handlersByPath.get('/verify'), verifyRazorpayPayment)
  assert.equal(handlersByPath.get('/v2/order'), createRazorpayOrder)
  assert.equal(handlersByPath.get('/v2/verify'), verifyRazorpayPayment)
  assert.equal(handlersByPath.get('/v2/status'), getRazorpayPaymentStatus)
})

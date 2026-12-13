import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import cors from 'cors'
import express from 'express'
import jwt from 'jsonwebtoken'
import { mock, test } from 'node:test'

const execFileAsync = promisify(execFile)
const csrfToken = 'http-integration-csrf-token'
const allowedOrigin = 'https://haston.test'
const googleClientId = 'haston-http-test-client'
const phone = '+919876543210'
const linkedPhone = '+919876543211'
const rateLimitedPhone = '+919876543212'
const adminPhone = '+919876543213'
const otpSendCalls = []
const consumedOtps = new Set()
const store = {
  id: 7,
  slug: 'haston',
  status: 'ACTIVE',
  tenant: { status: 'ACTIVE' },
}
const admin = {
  id: 101,
  email: 'admin@example.test',
  name: 'HTTP Test Admin',
  role: 'ADMIN',
  isActive: true,
  storeId: null,
  password: '',
}
const customer = {
  id: 202,
  email: 'customer@example.test',
  name: 'HTTP Test Customer',
  role: 'CUSTOMER',
  isActive: true,
  storeId: store.id,
  password: '',
}
const databaseState = { users: [], identities: [], nextUserId: 1000 }

const prisma = {
  user: {
    findUnique: async ({ where }) => databaseState.users.find((user) => (
      where.id !== undefined ? user.id === where.id : user.email === where.email
    )) || null,
    create: async ({ data }) => {
      const user = {
        id: databaseState.nextUserId++,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      }
      databaseState.users.push(user)
      return user
    },
  },
  store: {
    findUnique: async () => store,
  },
  adminAssignment: {
    findMany: async ({ where }) => {
      const user = databaseState.users.find((candidate) => candidate.id === where.userId)
      if (!user || user.role !== where.role || user.role !== 'ADMIN') return []
      return [{
        id: 1,
        userId: user.id,
        role: user.role,
        storeId: store.id,
        isActive: true,
        brandId: null,
        store,
        brand: null,
      }]
    },
  },
  authIdentity: {
    findUnique: async ({ where, include }) => {
      let identity
      if (where.provider_providerSubject) {
        const { provider, providerSubject } = where.provider_providerSubject
        identity = databaseState.identities.find((item) => item.provider === provider && item.providerSubject === providerSubject)
      } else if (where.userId_provider) {
        const { userId, provider } = where.userId_provider
        identity = databaseState.identities.find((item) => item.userId === userId && item.provider === provider)
      }
      if (!identity || !include?.user) return identity || null
      return { ...identity, user: databaseState.users.find((user) => user.id === identity.userId) || null }
    },
    create: async ({ data }) => {
      const identity = { id: databaseState.identities.length + 1, ...data }
      databaseState.identities.push(identity)
      return identity
    },
  },
  $transaction: async (operation) => operation(prisma),
}

const verifyGoogleIdToken = async (credential, audience) => {
  const prefix = 'mock-google:'
  if (typeof credential !== 'string' || !credential.startsWith(prefix)) {
    throw new Error('Invalid mocked Google credential')
  }
  return {
    aud: audience,
    iss: 'https://accounts.google.com',
    exp: Math.floor(Date.now() / 1000) + 300,
    sub: 'google-subject-http-test',
    email: customer.email,
    email_verified: true,
    name: customer.name,
    nonce: credential.slice(prefix.length),
  }
}

mock.module(new URL('../lib/prisma.js', import.meta.url).href, {
  defaultExport: prisma,
  namedExports: { prisma },
})
mock.module(new URL('../services/googleIdentityService.js', import.meta.url).href, {
  namedExports: { verifyGoogleIdToken },
})
mock.module(new URL('../services/customerOrderTracking.js', import.meta.url).href, {
  namedExports: { createOrderTrackingHandler: () => async () => {} },
})

const noOpController = async (_req, res) => res.json({})
const adminControllerExports = Object.fromEntries([
  'getAdminDashboard', 'getAdminAnalytics', 'getAdminStores', 'getRecentOrders',
  'getAdminProducts', 'getAdminProductById', 'createAdminProduct', 'updateAdminProduct',
  'deleteAdminProduct', 'getAdminOrders', 'updateAdminOrderStatus', 'collectAdminCodPayment',
  'deleteAdminOrder', 'getAdminCategories', 'createAdminCategory', 'updateAdminCategory',
  'deleteAdminCategory', 'getAdminBrands', 'createAdminBrand', 'updateAdminBrand',
  'deleteAdminBrand', 'getAdminUsers', 'createAdminUser', 'updateAdminUser', 'deleteAdminUser',
  'getAdminCoupons', 'createAdminCoupon', 'updateAdminCoupon', 'deleteAdminCoupon',
  'getAdminReviews', 'updateAdminReview', 'deleteAdminReview', 'getAdminSettings',
  'updateAdminSettings', 'getAdminInventory', 'updateAdminInventory', 'getLowStockInventory',
  'getSalesReports', 'exportAdminReport', 'getAdminInventoryHistory', 'getAdminOrderById',
  'confirmAdminShipmentPackage', 'uploadProductImages', 'createProductImageUpload',
  'assignAdminShipmentAwb', 'generateAdminShipmentLabel', 'requestAdminShipmentPickup',
  'createAdminShipmentManifest', 'printAdminShipmentManifest',
  'getAdminShipmentManifestOperations', 'getAdminShipmentOperations',
  'reconcileAdminShipment', 'releaseAbandonedShipmentWorkerLease',
].map((name) => [name, noOpController]))
Object.assign(adminControllerExports, {
  getAdminDashboard: async (_req, res) => res.json({ revenue: 0 }),
  getAdminOrders: async (_req, res) => res.json([]),
  getAdminInventory: async (_req, res) => res.json({ items: [] }),
  getLowStockInventory: async (_req, res) => res.json([]),
})
mock.module(new URL('../controllers/adminController.js', import.meta.url).href, {
  namedExports: adminControllerExports,
})
mock.module(new URL('../controllers/customerCommerceController.js', import.meta.url).href, {
  namedExports: Object.fromEntries([
    'getCouponSuggestions', 'getCart', 'getAddresses', 'createAddress', 'updateAddress', 'deleteAddress', 'setAddressDefault',
    'addCartItem', 'updateCartItem', 'removeCartItem', 'clearCart', 'getWishlist',
    'addWishlistItem', 'removeWishlistItem', 'validateCheckout', 'getCodEligibility',
    'createCodOrder', 'createOrder', 'getOrders', 'getOrder', 'getOrderTracking',
  ].map((name) => [name, noOpController])),
})
mock.module(new URL('../controllers/bulkProductImportController.js', import.meta.url).href, {
  namedExports: {
    receiveBulkProductImportFiles: noOpController,
    validateBulkProductImportRequest: noOpController,
  },
})
mock.module(new URL('../controllers/categoryImageUploadController.js', import.meta.url).href, {
  namedExports: { uploadAdminCategoryImage: noOpController },
})

const [
  { createPhoneOtpHandlers },
  { createAuthRouter },
  { resolveStore },
  csrfMiddleware,
  adminRoutes,
  customerRoutes,
  { notFound, errorHandler },
] = await Promise.all([
  import('../controllers/phoneOtpController.js'),
  import('../routes/authRoutes.js'),
  import('../middleware/storeMiddleware.js'),
  import('../middleware/csrfMiddleware.js').then((module) => module.default),
  import('../routes/adminRoutes.js').then((module) => module.default),
  import('../routes/customerRoutes.js').then((module) => module.default),
  import('../middleware/errorMiddleware.js'),
])

const createOtpHandlers = (sessionCookieName) => createPhoneOtpHandlers({
  prismaClient: prisma,
  otpService: {
    sendOtp: async (verifiedPhone) => {
      otpSendCalls.push(verifiedPhone)
      return true
    },
    verifyOtp: async (_verifiedPhone, otp) => ['111111', '222222', '333333', '444444', '555555'].includes(otp),
  },
  otpClaimer: async (_client, verifiedPhone, otp) => {
    const key = `${verifiedPhone}:${otp}`
    if (consumedOtps.has(key)) return false
    consumedOtps.add(key)
    return true
  },
  controls: {
    reserveCooldown: () => true,
    releaseCooldown: () => {},
  },
  hashPassword: async (password) => `test-hash:${password}`,
  sessionCookieName,
  logger: { error() {} },
})

const otpRouteControls = {
  allowSend: (_ip, verifiedPhone) => verifiedPhone !== rateLimitedPhone,
  allowVerify: () => true,
}

const authRouter = createAuthRouter({
  otpHandlers: createOtpHandlers('token'),
  customerOtpHandlers: createOtpHandlers('customer_token'),
  otpControls: otpRouteControls,
})

const app = express()
app.set('trust proxy', 'loopback')
app.use(cors({
  credentials: true,
  origin: (origin, callback) => {
    if (!origin || origin === allowedOrigin) return callback(null, true)
    return callback(new Error('Origin is not allowed by CORS'))
  },
}))
app.use(express.json())
app.use('/api', resolveStore)
app.use('/api', csrfMiddleware)
app.use('/api/auth', authRouter)
app.use('/api/admin', adminRoutes)
app.use('/api', customerRoutes)
app.use(notFound)
app.use(errorHandler)

const setCookies = (response) => (
  typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') || '']
)

const cookieNames = (response) => setCookies(response)
  .map((cookie) => cookie.split(';', 1)[0].split('=', 1)[0])
  .filter(Boolean)

const authCookieNames = (response) => cookieNames(response)
  .filter((name) => ['token', 'admin_token', 'customer_token'].includes(name))

const sessionCookie = (response, name) => {
  const cookie = setCookies(response).find((value) => value.startsWith(`${name}=`))
  assert.ok(cookie, `expected ${name} in Set-Cookie`)
  return cookie.split(';', 1)[0]
}

const request = (baseUrl, path, {
  method = 'GET',
  body,
  cookies = [],
  origin = allowedOrigin,
  csrfHeader = csrfToken,
  headers: extraHeaders = {},
} = {}) => {
  const headers = {
    ...extraHeaders,
    cookie: [`csrf_token=${csrfToken}`, ...cookies].join('; '),
  }
  if (origin !== null) headers.origin = origin
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    headers['x-csrf-token'] = csrfHeader
  }
  return fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
}

const mockGoogleCredential = (nonce) => `mock-google:${nonce}`

test('mounted Express auth routes isolate sessions and preserve legacy cookie flows', async (t) => {
  const originalEnv = {
    JWT_SECRET: process.env.JWT_SECRET,
    JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN,
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    CORS_ORIGINS: process.env.CORS_ORIGINS,
    NODE_ENV: process.env.NODE_ENV,
  }
  process.env.JWT_SECRET = 'http-session-test-jwt-secret'
  process.env.JWT_EXPIRES_IN = '7d'
  process.env.GOOGLE_CLIENT_ID = googleClientId
  process.env.CORS_ORIGINS = allowedOrigin
  process.env.NODE_ENV = 'test'

  databaseState.users.splice(0, databaseState.users.length,
    { ...admin, password: '' },
    { ...customer, password: '' },
  )
  databaseState.identities.splice(0, databaseState.identities.length,
    { id: 1, provider: 'google', providerSubject: 'google-subject-http-test', userId: customer.id },
  )
  databaseState.nextUserId = 1000
  otpSendCalls.length = 0
  consumedOtps.clear()

  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections?.()
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  test('server mounts Admin routes before the customer catch-all router', async () => {
    const serverSource = await readFile(new URL('../server.js', import.meta.url), 'utf8')
    const adminMount = serverSource.indexOf("app.use('/api/admin', adminRoutes)")
    const customerMount = serverSource.indexOf("app.use('/api', customerRoutes)")
    assert.notEqual(adminMount, -1)
    assert.notEqual(customerMount, -1)
    assert.ok(adminMount < customerMount)
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}`

  const adminPassword = 'admin-password-http-test'
  const customerPassword = 'customer-password-http-test'
  const bcrypt = await import('bcryptjs')
  databaseState.users.find((user) => user.id === admin.id).password = await bcrypt.default.hash(adminPassword, 4)
  databaseState.users.find((user) => user.id === customer.id).password = await bcrypt.default.hash(customerPassword, 4)

  const adminLogin = await request(baseUrl, '/api/auth/admin/login', {
    method: 'POST',
    body: { email: admin.email, password: adminPassword },
  })
  assert.equal(adminLogin.status, 200)
  assert.deepEqual(authCookieNames(adminLogin), ['admin_token'])
  assert.equal((await adminLogin.clone().json()).token, undefined)
  const adminCookie = sessionCookie(adminLogin, 'admin_token')
  assert.match(setCookies(adminLogin).find((value) => value.startsWith('admin_token=')), /HttpOnly/i)
  assert.match(setCookies(adminLogin).find((value) => value.startsWith('admin_token=')), /Path=\//i)

  const customerLogin = await request(baseUrl, '/api/auth/customer/login', {
    method: 'POST',
    body: { email: customer.email, password: customerPassword },
  })
  assert.equal(customerLogin.status, 200)
  assert.deepEqual(authCookieNames(customerLogin), ['customer_token'])
  const customerCookie = sessionCookie(customerLogin, 'customer_token')

  const legacyLogin = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { email: admin.email, password: adminPassword },
  })
  assert.equal(legacyLogin.status, 200)
  assert.deepEqual(authCookieNames(legacyLogin), ['token'])
  assert.equal((await legacyLogin.clone().json()).token, undefined)
  const legacyCookie = sessionCookie(legacyLogin, 'token')
  const legacyCookieHeader = setCookies(legacyLogin).find((value) => value.startsWith('token='))
  assert.match(legacyCookieHeader, /HttpOnly/i)
  assert.match(legacyCookieHeader, /Path=\//i)

  assert.equal((await request(baseUrl, '/api/auth/admin/profile', { cookies: [adminCookie] })).status, 200)
  assert.equal((await request(baseUrl, '/api/auth/customer/profile', { cookies: [customerCookie] })).status, 200)
  assert.equal((await request(baseUrl, '/api/auth/customer/profile', { cookies: [adminCookie] })).status, 401)
  assert.equal((await request(baseUrl, '/api/auth/admin/profile', { cookies: [customerCookie] })).status, 401)

  const adminLogout = await request(baseUrl, '/api/auth/admin/logout', {
    method: 'POST',
    cookies: [adminCookie, customerCookie],
    body: {},
  })
  assert.deepEqual(authCookieNames(adminLogout), ['admin_token'])
  assert.match(setCookies(adminLogout).find((value) => value.startsWith('admin_token=')), /Path=\//i)
  const csrfBlockedLogout = await request(baseUrl, '/api/auth/admin/logout', {
    method: 'POST',
    cookies: [adminCookie, customerCookie],
    body: {},
    csrfHeader: 'wrong-csrf-token',
  })
  assert.equal(csrfBlockedLogout.status, 403)
  const customerLogout = await request(baseUrl, '/api/auth/customer/logout', {
    method: 'POST',
    cookies: [adminCookie, customerCookie],
    body: {},
  })
  assert.deepEqual(authCookieNames(customerLogout), ['customer_token'])

  const legacyToken = legacyCookie.slice('token='.length)
  const customerLegacyToken = jwt.sign({ id: customer.id }, process.env.JWT_SECRET)
  const legacyCustomerCookie = `token=${customerLegacyToken}`
  const customerBearer = `Bearer ${customerLegacyToken}`
  const adminBearer = `Bearer ${legacyToken}`
  for (const auth of [
    { cookies: [legacyCustomerCookie] },
    { headers: { authorization: customerBearer } },
  ]) {
    const cookies = auth.cookies || []
    assert.equal((await request(baseUrl, '/api/auth/customer/profile', { cookies, headers: auth.headers })).status, 401)
  }
  for (const auth of [
    { cookies: [legacyCookie] },
    { headers: { authorization: adminBearer } },
  ]) {
    const cookies = auth.cookies || []
    assert.equal((await request(baseUrl, '/api/auth/admin/profile', { cookies, headers: auth.headers })).status, 401)
  }

  assert.equal((await request(baseUrl, '/api/auth/profile', { cookies: [legacyCookie] })).status, 200)
  assert.equal((await request(baseUrl, '/api/auth/profile', {
    headers: { authorization: adminBearer },
  })).status, 200)

  assert.equal((await request(baseUrl, '/api/admin/orders', { cookies: [adminCookie] })).status, 200)
  assert.equal((await request(baseUrl, '/api/admin/not-a-route', { cookies: [adminCookie] })).status, 404)
  assert.equal((await request(baseUrl, '/api/cart', { cookies: [customerCookie] })).status, 200)
  assert.equal((await request(baseUrl, '/api/admin/orders', { cookies: [customerCookie] })).status, 401)
  assert.equal((await request(baseUrl, '/api/cart', { cookies: [adminCookie] })).status, 401)

  const addressRequests = [
    { method: 'GET', path: '/api/addresses' },
    { method: 'POST', path: '/api/addresses', body: {} },
    { method: 'PATCH', path: '/api/addresses/1', body: { line1: 'Updated Road' } },
    { method: 'DELETE', path: '/api/addresses/1', body: {} },
    { method: 'PUT', path: '/api/addresses/1/default', body: {} },
  ]
  for (const addressRequest of addressRequests) {
    const options = { method: addressRequest.method, body: addressRequest.body }
    assert.equal(
      (await request(baseUrl, addressRequest.path, options)).status,
      401,
      `${addressRequest.method} ${addressRequest.path} requires authentication`,
    )
    assert.equal(
      (await request(baseUrl, addressRequest.path, { ...options, cookies: [adminCookie] })).status,
      401,
      `${addressRequest.method} ${addressRequest.path} rejects Admin authentication`,
    )
    assert.equal(
      (await request(baseUrl, addressRequest.path, { ...options, cookies: [customerCookie] })).status,
      200,
      `${addressRequest.method} ${addressRequest.path} accepts Customer authentication`,
    )
  }

  const noOrigin = await request(baseUrl, '/api/auth/customer/google/nonce', { origin: null })
  assert.equal(noOrigin.status, 403)
  const badGoogleCsrf = await request(baseUrl, '/api/auth/customer/google', {
    method: 'POST',
    body: { credential: 'mock-google:unused' },
    csrfHeader: 'wrong-csrf-token',
  })
  assert.equal(badGoogleCsrf.status, 403)

  const legacyNonceResponse = await request(baseUrl, '/api/auth/google/nonce')
  assert.equal(legacyNonceResponse.status, 200)
  const legacyNonce = (await legacyNonceResponse.json()).nonce
  const legacyNonceOnCustomer = await request(baseUrl, '/api/auth/customer/google', {
    method: 'POST',
    cookies: [`google_login_nonce=${legacyNonce}`],
    body: { credential: mockGoogleCredential(legacyNonce) },
  })
  assert.equal(legacyNonceOnCustomer.status, 401)
  const successfulLegacyGoogleLogin = await request(baseUrl, '/api/auth/google', {
    method: 'POST',
    cookies: [`google_login_nonce=${legacyNonce}`],
    body: { credential: mockGoogleCredential(legacyNonce) },
  })
  assert.equal(successfulLegacyGoogleLogin.status, 200)
  assert.deepEqual(authCookieNames(successfulLegacyGoogleLogin), ['token'])

  const customerNonceResponse = await request(baseUrl, '/api/auth/customer/google/nonce')
  assert.equal(customerNonceResponse.status, 200)
  const customerNonce = (await customerNonceResponse.json()).nonce
  const customerNonceCookie = setCookies(customerNonceResponse).find((value) => value.startsWith('google_login_nonce='))
  assert.match(customerNonceCookie, /Path=\/api\/auth\/customer\/google/i)
  assert.match(customerNonceCookie, /HttpOnly/i)
  const customerNonceOnLegacy = await request(baseUrl, '/api/auth/google', {
    method: 'POST',
    cookies: [`google_login_nonce=${customerNonce}`],
    body: { credential: mockGoogleCredential(customerNonce) },
  })
  assert.equal(customerNonceOnLegacy.status, 401)

  const successfulGoogleLogin = await request(baseUrl, '/api/auth/customer/google', {
    method: 'POST',
    cookies: [`google_login_nonce=${customerNonce}`],
    body: { credential: mockGoogleCredential(customerNonce) },
  })
  assert.equal(successfulGoogleLogin.status, 200)
  assert.deepEqual(authCookieNames(successfulGoogleLogin), ['customer_token'])
  assert.equal((await successfulGoogleLogin.clone().json()).token, undefined)

  const customerRegistrationSend = await request(baseUrl, '/api/auth/customer/phone/register/send', {
    method: 'POST',
    body: { phone },
  })
  assert.equal(customerRegistrationSend.status, 200)
  const customerRegistration = await request(baseUrl, '/api/auth/customer/phone/register/verify', {
    method: 'POST',
    body: { phone, otp: '111111', name: 'OTP Customer', email: 'otp-customer@example.test', password: 'otp-password-test' },
  })
  assert.equal(customerRegistration.status, 201)
  assert.deepEqual(authCookieNames(customerRegistration), ['customer_token'])
  const registrationBody = await customerRegistration.clone().json()
  assert.equal(registrationBody.user.role, 'CUSTOMER')
  assert.equal(registrationBody.token, undefined)
  const registeredCustomerCookie = sessionCookie(customerRegistration, 'customer_token')
  assert.equal((await request(baseUrl, '/api/auth/customer/profile', {
    cookies: [registeredCustomerCookie],
  })).status, 200)

  const customerLoginSend = await request(baseUrl, '/api/auth/customer/phone/login/send', {
    method: 'POST',
    body: { phone },
  })
  assert.equal(customerLoginSend.status, 200)
  const customerOtpLogin = await request(baseUrl, '/api/auth/customer/phone/login/verify', {
    method: 'POST',
    body: { phone, otp: '222222' },
  })
  assert.equal(customerOtpLogin.status, 200)
  assert.deepEqual(authCookieNames(customerOtpLogin), ['customer_token'])
  assert.equal((await customerOtpLogin.clone().json()).token, undefined)

  const invalidOtp = await request(baseUrl, '/api/auth/customer/phone/login/verify', {
    method: 'POST',
    body: { phone, otp: '000000' },
  })
  assert.equal(invalidOtp.status, 401)
  assert.deepEqual(authCookieNames(invalidOtp), [])

  const rateLimited = await request(baseUrl, '/api/auth/customer/phone/login/send', {
    method: 'POST',
    body: { phone: rateLimitedPhone },
  })
  assert.equal(rateLimited.status, 429)
  assert.equal(otpSendCalls.includes(rateLimitedPhone), false)

  const missingOtpOrigin = await request(baseUrl, '/api/auth/customer/phone/login/send', {
    method: 'POST',
    origin: null,
    body: { phone: linkedPhone },
  })
  assert.equal(missingOtpOrigin.status, 403)
  const badOtpCsrf = await request(baseUrl, '/api/auth/customer/phone/login/send', {
    method: 'POST',
    csrfHeader: 'incorrect',
    body: { phone: linkedPhone },
  })
  assert.equal(badOtpCsrf.status, 403)

  for (const credentials of [
    [`admin_token=${jwt.sign({ id: admin.id }, process.env.JWT_SECRET)}`],
    [legacyCookie],
  ]) {
    const unauthorizedLink = await request(baseUrl, '/api/auth/customer/phone/link/send', {
      method: 'POST',
      cookies: credentials,
      body: { phone: linkedPhone },
    })
    assert.equal(unauthorizedLink.status, 401)
  }
  const unauthorizedBearerLink = await request(baseUrl, '/api/auth/customer/phone/link/send', {
    method: 'POST',
    headers: { authorization: customerBearer },
    body: { phone: linkedPhone },
  })
  assert.equal(unauthorizedBearerLink.status, 401)
  const csrfBlockedLink = await request(baseUrl, '/api/auth/customer/phone/link/send', {
    method: 'POST',
    cookies: [registeredCustomerCookie],
    csrfHeader: 'wrong-csrf-token',
    body: { phone: linkedPhone },
  })
  assert.equal(csrfBlockedLink.status, 403)

  const legacyCustomerLinkSend = await request(baseUrl, '/api/auth/phone/link/send', {
    method: 'POST',
    cookies: [legacyCustomerCookie],
    body: { phone: linkedPhone },
  })
  assert.equal(legacyCustomerLinkSend.status, 200)

  const customerLinkSend = await request(baseUrl, '/api/auth/customer/phone/link/send', {
    method: 'POST',
    cookies: [customerCookie],
    body: { phone: linkedPhone },
  })
  assert.equal(customerLinkSend.status, 200)
  const customerLinkVerify = await request(baseUrl, '/api/auth/customer/phone/link/verify', {
    method: 'POST',
    cookies: [customerCookie],
    body: { phone: linkedPhone, otp: '333333' },
  })
  assert.equal(customerLinkVerify.status, 200)

  const legacyOtpLoginSend = await request(baseUrl, '/api/auth/phone/login/send', {
    method: 'POST',
    body: { phone },
  })
  assert.equal(legacyOtpLoginSend.status, 200)
  const legacyOtpLogin = await request(baseUrl, '/api/auth/phone/login/verify', {
    method: 'POST',
    body: { phone, otp: '444444' },
  })
  assert.equal(legacyOtpLogin.status, 200)
  assert.deepEqual(authCookieNames(legacyOtpLogin), ['token'])

  databaseState.identities.push({
    id: databaseState.identities.length + 1,
    provider: 'phone',
    providerSubject: adminPhone,
    userId: admin.id,
  })
  const adminOtpLoginSend = await request(baseUrl, '/api/auth/customer/phone/login/send', {
    method: 'POST',
    body: { phone: adminPhone },
  })
  assert.equal(adminOtpLoginSend.status, 200)
  const adminOtpLogin = await request(baseUrl, '/api/auth/customer/phone/login/verify', {
    method: 'POST',
    body: { phone: adminPhone, otp: '555555' },
  })
  assert.equal(adminOtpLogin.status, 401)
  assert.deepEqual(authCookieNames(adminOtpLogin), [])

  const scriptEnv = {
    ...process.env,
    BASE_URL: baseUrl,
    ADMIN_EMAIL: admin.email,
    ADMIN_PASSWORD: adminPassword,
  }
  for (const script of ['verify-admin-endpoints.mjs', 'verify-inventory.mjs']) {
    const scriptPath = fileURLToPath(new URL(`../${script}`, import.meta.url))
    const result = await execFileAsync(process.execPath, [scriptPath], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: scriptEnv,
      timeout: 10_000,
    })
    assert.ok(result.stdout.includes('dashboard') || result.stdout.includes('inventoryStatus'))
  }
})

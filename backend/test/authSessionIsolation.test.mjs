import assert from 'node:assert/strict'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { test } from 'node:test'
import {
  adminLoginUser,
  customerLoginUser,
  createLoginUserHandler,
  getProfile,
  logoutAdminUser,
  logoutCustomerUser,
} from '../controllers/authController.js'
import csrfMiddleware from '../middleware/csrfMiddleware.js'
import {
  createAuthMiddleware,
  protectAdmin,
  protectCustomer,
} from '../middleware/authMiddleware.js'
import { createAuthRouter } from '../routes/authRoutes.js'
import adminRoutes from '../routes/adminRoutes.js'
import customerRoutes from '../routes/customerRoutes.js'
import razorpayRoutes from '../routes/razorpayRoutes.js'

process.env.JWT_SECRET = 'auth-session-isolation-test-secret'
process.env.NODE_ENV = 'test'

const admin = {
  id: 11,
  email: 'admin@example.test',
  name: 'Database Admin',
  role: 'ADMIN',
  isActive: true,
  storeId: null,
  password: '',
}
const customer = {
  id: 22,
  email: 'customer@example.test',
  name: 'Database Customer',
  role: 'CUSTOMER',
  isActive: true,
  storeId: 7,
  password: '',
}

const makeResponse = () => ({
  statusCode: 200,
  body: null,
  cookies: {},
  clearedCookies: [],
  status(code) {
    this.statusCode = code
    return this
  },
  json(body) {
    this.body = body
    return this
  },
  cookie(name, value, options) {
    this.cookies[name] = { value, options }
    return this
  },
  clearCookie(name, options) {
    this.clearedCookies.push({ name, options })
    return this
  },
  set() {
    return this
  },
})

const makeDatabase = (users) => ({
  user: {
    findUnique: async ({ where }) => users.find((user) => (
      where.id !== undefined ? user.id === where.id : user.email === where.email
    )) || null,
  },
})

const invokeMiddleware = async (middleware, request) => {
  const response = makeResponse()
  let nextError = null
  await middleware(request, response, (error) => { nextError = error || null })
  return { request, response, nextError }
}

const makeRequest = (cookie, store = { id: 7 }) => ({
  headers: cookie ? { cookie } : {},
  contextType: 'STORE',
  store,
})

const makeAuth = (users) => {
  const prismaClient = makeDatabase(users)
  const adminContextResolver = async (_req, user) => (
    user.role === 'ADMIN'
      ? { userId: user.id, role: user.role, accessScope: 'STORE' }
      : null
  )
  return {
    admin: createAuthMiddleware({
      prismaClient,
      cookieName: 'admin_token',
      accountType: 'admin',
      adminContextResolver,
    }),
    customer: createAuthMiddleware({
      prismaClient,
      cookieName: 'customer_token',
      accountType: 'customer',
      adminContextResolver,
    }),
  }
}

test('admin and customer password logins issue separate HttpOnly cookies and enforce account type', async () => {
  const users = [
    { ...admin, password: await bcrypt.hash('admin-password', 4) },
    { ...customer, password: await bcrypt.hash('customer-password', 4) },
  ]
  const prismaClient = makeDatabase(users)
  const adminHandler = createLoginUserHandler({
    prismaClient,
    accountType: 'admin',
    sessionCookieName: 'admin_token',
    adminContextResolver: async () => ({ role: 'ADMIN', accessScope: 'STORE' }),
  })
  const customerHandler = createLoginUserHandler({
    prismaClient,
    accountType: 'customer',
    sessionCookieName: 'customer_token',
  })

  const adminResponse = makeResponse()
  await adminHandler({
    body: { email: admin.email, password: 'admin-password' },
    store: { id: 7 },
    contextType: 'STORE',
  }, adminResponse)
  assert.equal(adminResponse.statusCode, 200)
  assert.equal(adminResponse.cookies.admin_token.options.httpOnly, true)
  assert.equal(adminResponse.cookies.customer_token, undefined)
  assert.equal(adminResponse.body.user.name, admin.name)
  assert.equal(adminResponse.body.token, undefined)
  assert.equal(jwt.verify(adminResponse.cookies.admin_token.value, process.env.JWT_SECRET).id, admin.id)

  const customerResponse = makeResponse()
  await customerHandler({
    body: { email: customer.email, password: 'customer-password' },
    store: { id: 7 },
    contextType: 'STORE',
  }, customerResponse)
  assert.equal(customerResponse.statusCode, 200)
  assert.equal(customerResponse.cookies.customer_token.options.httpOnly, true)
  assert.equal(customerResponse.cookies.admin_token, undefined)
  assert.equal(customerResponse.body.user.name, customer.name)
  assert.equal(jwt.verify(customerResponse.cookies.customer_token.value, process.env.JWT_SECRET).id, customer.id)

  const wrongRole = makeResponse()
  await customerHandler({
    body: { email: admin.email, password: 'admin-password' },
    store: { id: 7 },
    contextType: 'STORE',
  }, wrongRole)
  assert.equal(wrongRole.statusCode, 401)
  assert.equal(wrongRole.cookies.customer_token, undefined)
})

test('legacy login keeps its cookie session without exposing a JWT in JSON', async () => {
  const user = { ...admin, password: await bcrypt.hash('admin-password', 4) }
  const handler = createLoginUserHandler({
    prismaClient: makeDatabase([user]),
    adminContextResolver: async () => ({ role: 'ADMIN', accessScope: 'STORE' }),
  })
  const response = makeResponse()
  await handler({
    body: { email: user.email, password: 'admin-password' },
    store: { id: 7 },
    contextType: 'STORE',
  }, response)
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.token, undefined)
  assert.equal(jwt.verify(response.cookies.token.value, process.env.JWT_SECRET).id, user.id)
  assert.equal(response.cookies.token.options.httpOnly, true)
})

test('admin and customer middleware accept only their role cookie', async () => {
  const users = [admin, customer]
  const { admin: adminAuth, customer: customerAuth } = makeAuth(users)
  const adminToken = jwt.sign({ id: admin.id, role: 'CUSTOMER' }, process.env.JWT_SECRET)
  const customerToken = jwt.sign({ id: customer.id, role: 'ADMIN' }, process.env.JWT_SECRET)

  const adminSession = await invokeMiddleware(adminAuth, makeRequest(`admin_token=${adminToken}`))
  assert.equal(adminSession.nextError, null)
  assert.equal(adminSession.request.user, admin)
  assert.equal(adminSession.request.adminContext.role, 'ADMIN')

  const customerOnAdmin = await invokeMiddleware(adminAuth, makeRequest(`customer_token=${customerToken}`))
  assert.match(customerOnAdmin.nextError.message, /Authorization token missing/)

  const customerSession = await invokeMiddleware(customerAuth, makeRequest(`customer_token=${customerToken}`))
  assert.equal(customerSession.nextError, null)
  assert.equal(customerSession.request.user, customer)

  const adminOnCustomer = await invokeMiddleware(customerAuth, makeRequest(`admin_token=${adminToken}`))
  assert.match(adminOnCustomer.nextError.message, /Authorization token missing/)

  const unassignedAdmin = await invokeMiddleware(createAuthMiddleware({
    prismaClient: makeDatabase([admin]),
    cookieName: 'admin_token',
    accountType: 'admin',
    adminContextResolver: async () => null,
  }), makeRequest(`admin_token=${adminToken}`))
  assert.match(unassignedAdmin.nextError.message, /not assigned/)

  const mismatchedStore = await invokeMiddleware(customerAuth, makeRequest(`customer_token=${customerToken}`, { id: 8 }))
  assert.match(mismatchedStore.nextError.message, /not a member/)

  const legacyAdmin = await invokeMiddleware(adminAuth, makeRequest(`token=${adminToken}`))
  assert.match(legacyAdmin.nextError.message, /Authorization token missing/)
  const bearerCustomer = await invokeMiddleware(customerAuth, {
    ...makeRequest(null),
    headers: { authorization: `Bearer ${customerToken}` },
  })
  assert.match(bearerCustomer.nextError.message, /Authorization token missing/)

  const legacyAuth = createAuthMiddleware({
    prismaClient: makeDatabase(users),
    cookieName: 'token',
    allowLegacyCookie: true,
    allowBearer: true,
    adminContextResolver: async (_req, user) => (
      user.role === 'ADMIN' ? { role: 'ADMIN', accessScope: 'STORE' } : null
    ),
  })
  assert.equal((await invokeMiddleware(legacyAuth, makeRequest(`token=${adminToken}`))).nextError, null)
  assert.equal((await invokeMiddleware(legacyAuth, {
    ...makeRequest(null),
    headers: { authorization: `Bearer ${customerToken}` },
  })).nextError, null)
})

test('profile response is derived from the authenticated database user', async () => {
  const response = makeResponse()
  await getProfile({ user: { ...customer, name: 'Current database name' } }, response)
  assert.deepEqual(response.body.user, {
    id: customer.id,
    email: customer.email,
    name: 'Current database name',
    role: customer.role,
    createdAt: undefined,
    updatedAt: undefined,
  })
})

test('coexisting scoped cookies authenticate independently and scoped logout clears only its cookie', async () => {
  const users = [admin, customer]
  const { admin: adminAuth, customer: customerAuth } = makeAuth(users)
  const adminToken = jwt.sign({ id: admin.id }, process.env.JWT_SECRET)
  const customerToken = jwt.sign({ id: customer.id }, process.env.JWT_SECRET)
  const bothCookies = `admin_token=${adminToken}; customer_token=${customerToken}`

  const adminSession = await invokeMiddleware(adminAuth, makeRequest(bothCookies))
  const customerSession = await invokeMiddleware(customerAuth, makeRequest(bothCookies))
  assert.equal(adminSession.request.user.id, admin.id)
  assert.equal(customerSession.request.user.id, customer.id)

  const adminLogout = makeResponse()
  await logoutAdminUser({ headers: { cookie: 'admin_token=expired-admin-session; customer_token=active-customer-session' } }, adminLogout)
  assert.deepEqual(adminLogout.clearedCookies.map(({ name }) => name), ['admin_token'])
  const customerLogout = makeResponse()
  await logoutCustomerUser({ headers: { cookie: 'admin_token=active-admin-session; customer_token=expired-customer-session' } }, customerLogout)
  assert.deepEqual(customerLogout.clearedCookies.map(({ name }) => name), ['customer_token'])
  assert.equal(adminLogout.clearedCookies[0].options.path, '/')
  assert.equal(customerLogout.clearedCookies[0].options.path, '/')
})

test('legacy auth endpoints remain available and scoped auth routes use their matching middleware', () => {
  const authRouter = createAuthRouter()
  const routeFor = (path, method) => authRouter.stack.find((layer) => (
    layer.route?.path === path && layer.route.methods[method]
  ))
  for (const [path, method] of [
    ['/admin/login', 'post'],
    ['/admin/profile', 'get'],
    ['/admin/logout', 'post'],
    ['/customer/login', 'post'],
    ['/customer/register', 'post'],
    ['/customer/profile', 'get'],
    ['/customer/logout', 'post'],
    ['/login', 'post'],
    ['/profile', 'get'],
    ['/logout', 'post'],
  ]) assert.ok(routeFor(path, method), `${method.toUpperCase()} ${path} should be registered`)

  assert.equal(routeFor('/admin/login', 'post').route.stack.at(-1).handle, adminLoginUser)
  assert.equal(routeFor('/customer/login', 'post').route.stack.at(-1).handle, customerLoginUser)
  assert.equal(routeFor('/admin/logout', 'post').route.stack[0].handle, logoutAdminUser)
  assert.equal(routeFor('/customer/logout', 'post').route.stack[0].handle, logoutCustomerUser)
  assert.equal(routeFor('/admin/profile', 'get').route.stack[0].handle, protectAdmin)
  assert.equal(routeFor('/customer/profile', 'get').route.stack[0].handle, protectCustomer)
  assert.equal(adminRoutes.stack[0].handle, protectAdmin)
  assert.equal(customerRoutes.stack[0].handle, protectCustomer)
  assert.equal(razorpayRoutes.stack[0].handle, protectCustomer)
})

test('CSRF validation applies to either scoped authentication cookie', () => {
  const invoke = (cookie, header, authorization) => {
    const request = {
      method: 'POST',
      headers: { cookie, ...(authorization ? { authorization } : {}) },
      get(name) { return name.toLowerCase() === 'x-csrf-token' ? header : undefined },
    }
    const response = makeResponse()
    let nextCalled = false
    csrfMiddleware(request, response, () => { nextCalled = true })
    return { response, nextCalled }
  }

  assert.equal(invoke('admin_token=expired-session', undefined).response.statusCode, 403)
  assert.equal(invoke('customer_token=expired-session', undefined).response.statusCode, 403)
  assert.equal(invoke('admin_token=session; customer_token=other; csrf_token=csrf-value', 'csrf-value').nextCalled, true)
  assert.equal(invoke('customer_token=session', 'incorrect').response.statusCode, 403)
  const cookieWithBearer = invoke('admin_token=session', undefined, 'Bearer legacy-session')
  assert.equal(cookieWithBearer.response.statusCode, 403)
  const bearerOnly = invoke('', undefined, 'Bearer legacy-session')
  assert.equal(bearerOnly.nextCalled, true)
})

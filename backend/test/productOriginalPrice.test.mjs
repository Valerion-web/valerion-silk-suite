import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mock, test } from 'node:test'

let storedProduct
let storedCart

const responseProduct = () => ({
  ...storedProduct,
  category: null,
  variants: [],
})

const prismaFacade = {
  product: {
    findMany: async () => storedProduct ? [responseProduct()] : [],
    findFirst: async () => storedProduct ? responseProduct() : null,
    findUnique: async () => responseProduct(),
  },
  cart: {
    findUnique: async () => storedCart,
  },
  $transaction: async (callback) => callback({
    product: {
      create: async ({ data }) => {
        storedProduct = { id: 1, ...data }
        return storedProduct
      },
      update: async ({ data }) => {
        Object.assign(storedProduct, data)
        return storedProduct
      },
      findUnique: async () => responseProduct(),
    },
  }),
}

mock.module(new URL('../lib/prisma.js', import.meta.url).href, {
  defaultExport: prismaFacade,
  namedExports: { prisma: prismaFacade },
})
mock.module(new URL('../middleware/storeMiddleware.js', import.meta.url).href, {
  namedExports: {
    storeWhere: (req, where = {}) => ({ ...where, storeId: req.store.id }),
  },
})
mock.module(new URL('../services/orderDeletion.js', import.meta.url).href, {
  namedExports: { deleteOrderIfUnshipped: async () => false },
})
mock.module(new URL('../services/shipmentPackageMeasurements.js', import.meta.url).href, {
  namedExports: { validateShipmentPackageMeasurements: (value) => value },
})
mock.module(new URL('../services/shipmentOperations.js', import.meta.url).href, {
  namedExports: { createShipmentOperationsService: () => ({}) },
})
mock.module(new URL('../services/adminShipmentManagement.js', import.meta.url).href, {
  namedExports: {
    createAdminShipmentOperationsHandler: () => async () => {},
    createAbandonedShipmentWorkerLeaseReleaseHandler: () => async () => {},
    createAdminShipmentReconciliationHandler: () => async () => {},
  },
})
mock.module(new URL('../services/adminCodPaymentLifecycle.js', import.meta.url).href, {
  namedExports: {
    cancelOrderWithCodPayment: async () => {},
    createAdminCodCollectionHandler: () => async () => {},
  },
})
mock.module(new URL('../services/customerOrderTracking.js', import.meta.url).href, {
  namedExports: { createOrderTrackingHandler: () => async () => {} },
})
mock.module(new URL('../services/shipmentQueue.js', import.meta.url).href, {
  namedExports: { queueShipment: async () => {} },
})
mock.module(new URL('../services/checkoutAddress.js', import.meta.url).href, {
  namedExports: { normalizeCheckoutAddress: (value) => value },
})

const [{ createAdminProduct, getAdminProducts, updateAdminProduct }, { getProducts }, { getCart }] = await Promise.all([
  import('../controllers/adminController.js'),
  import('../controllers/catalogController.js'),
  import('../controllers/customerCommerceController.js'),
])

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

const invoke = async (handler, { body = {}, params = {} } = {}) => {
  const response = makeResponse()
  let nextError = null
  await handler(
    { body, params, store: { id: 5 }, contextType: 'STORE', query: {}, user: { id: 9 } },
    response,
    (error) => { nextError = error },
  )
  return { response, nextError }
}

const createPayload = (originalPrice) => ({
  name: 'HASTON Jacket',
  price: 1500,
  ...(originalPrice !== undefined ? { originalPrice } : {}),
})

const seedProduct = (originalPrice = 3000) => {
  storedProduct = {
    id: 1,
    name: 'HASTON Jacket',
    slug: 'haston-jacket',
    price: 1500,
    originalPrice,
    discountPercent: 50,
    countInStock: 4,
    status: 'ACTIVE',
    storeId: 5,
  }
}

test('Admin product creation stores and returns a numeric original price', async () => {
  storedProduct = null
  let result = await invoke(createAdminProduct, { body: createPayload(3000) })
  assert.equal(result.nextError, null)
  assert.equal(result.response.statusCode, 201)
  assert.equal(storedProduct.originalPrice, 3000)
  assert.equal(result.response.body.originalPrice, 3000)

  storedProduct = null
  result = await invoke(createAdminProduct, { body: createPayload(0) })
  assert.equal(result.nextError, null)
  assert.equal(storedProduct.originalPrice, 0)
  assert.equal(result.response.body.originalPrice, 0)
})

test('Admin product creation stores blank or null original prices as null', async () => {
  for (const originalPrice of ['', null]) {
    storedProduct = null
    const { response, nextError } = await invoke(createAdminProduct, { body: createPayload(originalPrice) })
    assert.equal(nextError, null)
    assert.equal(response.body.originalPrice, null)
    assert.equal(storedProduct.originalPrice, null)
  }
})

test('Admin product updates a supplied value and clears it when explicitly null', async () => {
  seedProduct()
  let result = await invoke(updateAdminProduct, { body: { originalPrice: 3250 }, params: { id: '1' } })
  assert.equal(result.nextError, null)
  assert.equal(storedProduct.originalPrice, 3250)
  assert.equal(result.response.body.originalPrice, 3250)

  result = await invoke(updateAdminProduct, { body: { originalPrice: '' }, params: { id: '1' } })
  assert.equal(result.nextError, null)
  assert.equal(storedProduct.originalPrice, null)

  seedProduct(3250)
  result = await invoke(updateAdminProduct, { body: { originalPrice: null }, params: { id: '1' } })
  assert.equal(result.nextError, null)
  assert.equal(storedProduct.originalPrice, null)
  assert.equal(result.response.body.originalPrice, null)
})

test('Admin product updates that omit originalPrice preserve the stored value', async () => {
  seedProduct(3000)
  const { response, nextError } = await invoke(updateAdminProduct, { body: { name: 'Updated jacket' }, params: { id: '1' } })
  assert.equal(nextError, null)
  assert.equal(storedProduct.originalPrice, 3000)
  assert.equal(response.body.originalPrice, 3000)
})

test('Admin product creation and update reject invalid and negative original prices', async () => {
  for (const [handler, originalPrice, params] of [
    [createAdminProduct, 'not-a-price', {}],
    [updateAdminProduct, -1, { id: '1' }],
  ]) {
    seedProduct()
    const { response, nextError } = await invoke(handler, {
      body: handler === createAdminProduct ? createPayload(originalPrice) : { originalPrice },
      params,
    })
    assert.equal(response.statusCode, 400)
    assert.match(nextError?.message || '', /Original price must be a non-negative number/)
  }
})

test('Admin product creation and update reject non-finite original prices', async () => {
  for (const originalPrice of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    for (const handler of [createAdminProduct, updateAdminProduct]) {
      seedProduct()
      const { response, nextError } = await invoke(handler, {
        body: handler === createAdminProduct ? createPayload(originalPrice) : { originalPrice },
        params: handler === createAdminProduct ? {} : { id: '1' },
      })
      assert.equal(response.statusCode, 400)
      assert.match(nextError?.message || '', /Original price must be a non-negative number/)
    }
  }
})

test('Selling price and original price update independently without changing the stored discount', async () => {
  seedProduct(3000)

  let result = await invoke(updateAdminProduct, { body: { price: 1800 }, params: { id: '1' } })
  assert.equal(result.nextError, null)
  assert.equal(storedProduct.price, 1800)
  assert.equal(storedProduct.originalPrice, 3000)
  assert.equal(storedProduct.discountPercent, 50)

  result = await invoke(updateAdminProduct, { body: { originalPrice: 4000 }, params: { id: '1' } })
  assert.equal(result.nextError, null)
  assert.equal(storedProduct.price, 1800)
  assert.equal(storedProduct.originalPrice, 4000)
  assert.equal(storedProduct.discountPercent, 50)
})

test('Admin and public product responses return the stored original price', async () => {
  seedProduct(3000)
  const adminResult = await invoke(getAdminProducts)
  assert.equal(adminResult.response.body[0].originalPrice, 3000)

  const publicResult = await invoke(getProducts)
  assert.equal(publicResult.response.body[0].originalPrice, 3000)
  assert.equal(publicResult.response.body[0].discountPercent, 50)
})

test('nested customer-commerce product responses preserve original price and stored discount', async () => {
  seedProduct(3000)
  storedCart = {
    id: 12,
    items: [{
      id: 17,
      product: { ...responseProduct(), imagesList: [] },
      variant: null,
      quantity: 2,
    }],
  }
  const { response, nextError } = await invoke(getCart)
  assert.equal(nextError, null)
  assert.equal(response.body.items[0].product.originalPrice, 3000)
  assert.equal(response.body.items[0].product.discountPercent, 50)
  assert.equal(response.body.items[0].unitPrice, 1500)
})

test('storefront mappings preserve numeric and null prices and display the stored discount', async () => {
  const [adminForm, hastonProducts, shop, card, detail, migration] = await Promise.all([
    readFile(new URL('../../src/components/admin/products/ProductsModule.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../../src/lib/hastonProducts.ts', import.meta.url), 'utf8'),
    readFile(new URL('../../src/routes/shop.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../../src/components/site/ProductCard.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../../src/routes/product.$productId.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../prisma/migrations/20261205000000_add_product_original_price/migration.sql', import.meta.url), 'utf8'),
  ])
  assert.equal(migration, 'ALTER TABLE "Product" ADD COLUMN "originalPrice" DOUBLE PRECISION;\n')
  assert.match(adminForm, /originalPrice:\s*form\.originalPrice\.trim\(\) \? Number\(form\.originalPrice\) : null/)
  assert.doesNotMatch(adminForm, /originalPrice:\s*Number\(form\.originalPrice\)\s*\|\|\s*0/)
  assert.match(hastonProducts, /originalPrice:\s*product\.originalPrice == null \? null : Number\(product\.originalPrice\)/)
  assert.match(hastonProducts, /discountPercent:\s*product\.discountPercent == null \? null : Number\(product\.discountPercent\)/)
  assert.match(hastonProducts, /originalPrice:\s*product\.originalPrice,/)
  assert.match(hastonProducts, /discountPercent:\s*product\.discountPercent,/)
  assert.match(shop, /originalPrice:\s*product\.originalPrice == null \? null : Number\(product\.originalPrice\)/)
  assert.match(shop, /discountPercent:\s*product\.discountPercent == null \? null : Number\(product\.discountPercent\)/)
  assert.match(card, /product\.originalPrice != null/)
  assert.match(card, /\{product\.discountPercent\}% off/)
  assert.match(card, /product\.discountPercent > 0/)
  assert.match(detail, /displayOriginalPrice != null/)
  assert.match(detail, /\{displayDiscountPercent\}% off/)
  assert.match(detail, /displayDiscountPercent > 0/)
  assert.match(shop, /product\.originalPrice != null/)
  assert.match(shop, /product\.discountPercent > 0/)
  for (const source of [card, detail, shop]) {
    assert.match(source, /maximumFractionDigits:\s*2/)
  }
  assert.doesNotMatch(`${card}\n${detail}\n${shop}`, /originalPrice\s*-\s*price|price\s*\/\s*originalPrice/)
})

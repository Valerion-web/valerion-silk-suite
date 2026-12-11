import assert from 'node:assert/strict'
import { test } from 'node:test'

const prismaModuleUrl = new URL('../lib/prisma.js', import.meta.url).href

test('deleteAdminCoupon uses an isolated transactional Prisma client', async (t) => {
  const unexpectedRootCall = async () => {
    throw new Error('A database operation used the root Prisma client instead of the transaction client')
  }
  const fakePrisma = {
    $transaction: async () => {
      throw new Error('Test transaction has not been configured')
    },
    order: { findFirst: unexpectedRootCall },
    shipment: {},
    shipmentOperation: {},
    shipmentManifest: {},
    payment: {},
    paymentRefund: {},
    shipmentReconciliationAudit: {},
    coupon: { findFirst: unexpectedRootCall, delete: unexpectedRootCall },
    couponProduct: { deleteMany: unexpectedRootCall },
    couponCategory: { deleteMany: unexpectedRootCall },
    couponUsage: { deleteMany: unexpectedRootCall },
  }

  t.mock.module(prismaModuleUrl, {
    exports: { default: fakePrisma, prisma: fakePrisma },
  })

  const { deleteAdminCoupon } = await import('../controllers/adminController.js')

  const makeTransaction = (coupon, { failAt } = {}) => {
    const calls = []
    const tx = {}
    const record = (operation, args) => {
      calls.push({ operation, args, client: tx })
      if (failAt === operation) throw new Error(`Transaction failed at ${operation}`)
    }

    tx.coupon = {
      findFirst: async (args) => {
        record('coupon.findFirst', args)
        return coupon
      },
      delete: async (args) => record('coupon.delete', args),
    }
    tx.couponProduct = {
      deleteMany: async (args) => record('couponProduct.deleteMany', args),
    }
    tx.couponCategory = {
      deleteMany: async (args) => record('couponCategory.deleteMany', args),
    }
    tx.couponUsage = {
      deleteMany: async (args) => record('couponUsage.deleteMany', args),
    }

    fakePrisma.$transaction = async (callback) => callback(tx)
    return { calls, tx }
  }

  const invoke = async (couponId = 13) => {
    const res = {
      statusCode: 200,
      body: undefined,
      status(code) {
        this.statusCode = code
        return this
      },
      json(body) {
        this.body = body
        return this
      },
    }
    let nextError
    await deleteAdminCoupon(
      { params: { id: String(couponId) }, store: { id: 7 } },
      res,
      (error) => { nextError = error },
    )
    return { res, nextError }
  }

  await t.test('used coupon returns 409 without deleting related rows or coupon', async () => {
    const { calls } = makeTransaction({ id: 12, usageCount: 2, usages: [] })
    const { res, nextError } = await invoke(12)

    assert.equal(res.statusCode, 409)
    assert.equal(res.body, undefined)
    assert.match(nextError.message, /usage history/)
    assert.deepEqual(calls.map(({ operation }) => operation), ['coupon.findFirst'])
  })

  await t.test('usage records block deletion even when usageCount is zero', async () => {
    const { calls } = makeTransaction({ id: 13, usageCount: 0, usages: [{ id: 91 }] })
    const { res, nextError } = await invoke()

    assert.equal(res.statusCode, 409)
    assert.equal(res.body, undefined)
    assert.match(nextError.message, /usage history/)
    assert.deepEqual(calls.map(({ operation }) => operation), ['coupon.findFirst'])
    assert.equal(calls.some(({ operation }) => operation === 'couponUsage.deleteMany'), false)
  })

  await t.test('unused coupon deletes product restrictions through the transaction client', async () => {
    const { calls, tx } = makeTransaction({
      id: 13,
      usageCount: 0,
      usages: [],
      couponProducts: [{ productId: 31 }],
    })
    const { res, nextError } = await invoke()

    assert.equal(nextError, undefined)
    assert.equal(res.statusCode, 200)
    assert.ok(calls.some(({ operation, args, client }) =>
      operation === 'couponProduct.deleteMany' &&
      client === tx &&
      args.where.couponId === 13))
  })

  await t.test('unused coupon deletes category restrictions through the transaction client', async () => {
    const { calls, tx } = makeTransaction({
      id: 13,
      usageCount: 0,
      usages: [],
      couponCategories: [{ categoryId: 44 }],
    })
    const { res, nextError } = await invoke()

    assert.equal(nextError, undefined)
    assert.equal(res.statusCode, 200)
    assert.ok(calls.some(({ operation, args, client }) =>
      operation === 'couponCategory.deleteMany' &&
      client === tx &&
      args.where.couponId === 13))
  })

  await t.test('successful deletion removes restrictions before the coupon in one transaction', async () => {
    const { calls, tx } = makeTransaction({ id: 13, usageCount: 0, usages: [] })
    const { res, nextError } = await invoke()

    assert.equal(nextError, undefined)
    assert.deepEqual(res.body, { message: 'Coupon deleted successfully' })
    assert.deepEqual(calls.map(({ operation }) => operation), [
      'coupon.findFirst',
      'couponProduct.deleteMany',
      'couponCategory.deleteMany',
      'coupon.delete',
    ])
    assert.ok(calls.every(({ client }) => client === tx))
    assert.deepEqual(calls[0].args.where, { id: 13, storeId: 7 })
    assert.deepEqual(calls[1].args, { where: { couponId: 13 } })
    assert.deepEqual(calls[2].args, { where: { couponId: 13 } })
    assert.deepEqual(calls[3].args, { where: { id: 13 } })
  })

  await t.test('transaction failure is forwarded without a success response', async () => {
    const { calls } = makeTransaction(
      { id: 13, usageCount: 0, usages: [] },
      { failAt: 'coupon.delete' },
    )
    const { res, nextError } = await invoke()

    assert.match(nextError.message, /Transaction failed at coupon.delete/)
    assert.equal(res.body, undefined)
    assert.equal(calls.at(-1).operation, 'coupon.delete')
  })
})

import assert from 'node:assert/strict'
import { constants as fsConstants } from 'node:fs'
import { access } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

const DATABASE_URL = 'postgresql://coupon_test_runner@127.0.0.1:55439/coupon_delete_test?schema=public'
const PGPASSFILE = 'E:\\PG-DISPOSABLE-TEST\\private\\pgpass.conf'
const EXPECTED_TABLES = [
  'Tenant',
  'Store',
  'User',
  'Order',
  'Product',
  'Category',
  'Coupon',
  'CouponUsage',
  'CouponProduct',
  'CouponCategory',
]
const FAILURE_FUNCTION = 'coupon_delete_integration_fail_fn'
const FAILURE_TRIGGER = 'coupon_delete_integration_fail_trigger'

const environmentNames = ['DATABASE_URL', 'PGPASSWORD', 'PGPASSFILE']

function snapshotEnvironment() {
  return new Map(environmentNames.map((name) => [
    name,
    {
      present: Object.prototype.hasOwnProperty.call(process.env, name),
      value: process.env[name],
    },
  ]))
}

function restoreEnvironment(snapshot) {
  for (const [name, saved] of snapshot) {
    if (saved.present) process.env[name] = saved.value
    else delete process.env[name]
  }
}

function makeFixture() {
  return {
    tenantIds: [],
    storeIds: [],
    productIds: [],
    categoryIds: [],
    couponIds: [],
    usageIds: [],
    userIds: [],
    orderIds: [],
    couponProductIds: [],
    couponCategoryIds: [],
    primaryStoreId: undefined,
    otherStoreId: undefined,
    couponId: undefined,
    couponCode: undefined,
  }
}

function recordInsertedId(rows, ids, description) {
  assert.equal(rows.length, 1, `${description} insert should return one row`)
  const id = Number(rows[0].id)
  assert.ok(Number.isSafeInteger(id) && id > 0, `${description} should return a valid ID`)
  ids.push(id)
  return id
}

async function createFixture(prisma, activeFixtures, {
  usageCount = 0,
  withUsage = false,
  withOtherStore = false,
  failOnCouponDelete = false,
} = {}) {
  const fixture = makeFixture()
  activeFixtures.add(fixture)
  const suffix = randomUUID().replace(/-/g, '')
  fixture.couponCode = `${failOnCouponDelete ? 'CIT-FAIL-' : 'CIT-'}${suffix}`

  await prisma.$transaction(async (tx) => {
    const tenantRows = await tx.$queryRaw`
      INSERT INTO public."Tenant" ("name", "slug", "updatedAt")
      VALUES (${`Coupon integration tenant ${suffix}`}, ${`cit-tenant-${suffix}`}, CURRENT_TIMESTAMP)
      RETURNING "id"
    `
    const tenantId = recordInsertedId(tenantRows, fixture.tenantIds, 'Tenant')

    const storeRows = await tx.$queryRaw`
      INSERT INTO public."Store" ("tenantId", "name", "slug", "updatedAt")
      VALUES (${tenantId}, ${`Coupon integration store ${suffix}`}, ${`cit-store-${suffix}`}, CURRENT_TIMESTAMP)
      RETURNING "id"
    `
    fixture.primaryStoreId = recordInsertedId(storeRows, fixture.storeIds, 'Store')

    if (withOtherStore) {
      const otherStoreRows = await tx.$queryRaw`
        INSERT INTO public."Store" ("tenantId", "name", "slug", "updatedAt")
        VALUES (${tenantId}, ${`Coupon integration other store ${suffix}`}, ${`cit-other-store-${suffix}`}, CURRENT_TIMESTAMP)
        RETURNING "id"
      `
      fixture.otherStoreId = recordInsertedId(otherStoreRows, fixture.storeIds, 'other Store')
    }

    const productRows = await tx.$queryRaw`
      INSERT INTO public."Product" ("name", "slug", "price", "storeId", "updatedAt")
      VALUES (${`Coupon integration product ${suffix}`}, ${`cit-product-${suffix}`}, 10, ${fixture.primaryStoreId}, CURRENT_TIMESTAMP)
      RETURNING "id"
    `
    const productId = recordInsertedId(productRows, fixture.productIds, 'Product')

    const categoryRows = await tx.$queryRaw`
      INSERT INTO public."Category" ("name", "slug", "storeId", "updatedAt")
      VALUES (${`Coupon integration category ${suffix}`}, ${`cit-category-${suffix}`}, ${fixture.primaryStoreId}, CURRENT_TIMESTAMP)
      RETURNING "id"
    `
    const categoryId = recordInsertedId(categoryRows, fixture.categoryIds, 'Category')

    const couponRows = await tx.$queryRaw`
      INSERT INTO public."Coupon" ("code", "discountType", "value", "usageCount", "storeId", "updatedAt")
      VALUES (${fixture.couponCode}, 'PERCENTAGE', 10, ${usageCount}, ${fixture.primaryStoreId}, CURRENT_TIMESTAMP)
      RETURNING "id"
    `
    fixture.couponId = recordInsertedId(couponRows, fixture.couponIds, 'Coupon')

    const couponProductRows = await tx.$queryRaw`
      INSERT INTO public."CouponProduct" ("couponId", "productId")
      VALUES (${fixture.couponId}, ${productId})
      RETURNING "id"
    `
    recordInsertedId(couponProductRows, fixture.couponProductIds, 'CouponProduct')

    const couponCategoryRows = await tx.$queryRaw`
      INSERT INTO public."CouponCategory" ("couponId", "categoryId")
      VALUES (${fixture.couponId}, ${categoryId})
      RETURNING "id"
    `
    recordInsertedId(couponCategoryRows, fixture.couponCategoryIds, 'CouponCategory')

    if (withUsage) {
      const userRows = await tx.$queryRaw`
        INSERT INTO public."User" ("email", "password", "storeId", "updatedAt")
        VALUES (${`cit-${suffix}@example.invalid`}, ${`synthetic-only-${suffix}`}, ${fixture.primaryStoreId}, CURRENT_TIMESTAMP)
        RETURNING "id"
      `
      const userId = recordInsertedId(userRows, fixture.userIds, 'User')

      const orderRows = await tx.$queryRaw`
        INSERT INTO public."Order" ("userId", "storeId", "totalPrice", "updatedAt")
        VALUES (${userId}, ${fixture.primaryStoreId}, 10, CURRENT_TIMESTAMP)
        RETURNING "id"
      `
      const orderId = recordInsertedId(orderRows, fixture.orderIds, 'Order')

      const usageRows = await tx.$queryRaw`
        INSERT INTO public."CouponUsage" ("couponId", "userId", "orderId")
        VALUES (${fixture.couponId}, ${userId}, ${orderId})
        RETURNING "id"
      `
      recordInsertedId(usageRows, fixture.usageIds, 'CouponUsage')
    }
  })

  return fixture
}

async function cleanupFixture(prisma, activeFixtures, fixture) {
  await prisma.$transaction(async (tx) => {
    for (const id of fixture.usageIds) {
      await tx.$executeRaw`DELETE FROM public."CouponUsage" WHERE "id" = ${id}`
    }
    for (const id of fixture.couponProductIds) {
      await tx.$executeRaw`DELETE FROM public."CouponProduct" WHERE "id" = ${id}`
    }
    for (const id of fixture.couponCategoryIds) {
      await tx.$executeRaw`DELETE FROM public."CouponCategory" WHERE "id" = ${id}`
    }
    for (const id of fixture.couponIds) {
      await tx.$executeRaw`DELETE FROM public."Coupon" WHERE "id" = ${id}`
    }
    for (const id of fixture.orderIds) {
      await tx.$executeRaw`DELETE FROM public."Order" WHERE "id" = ${id}`
    }
    for (const id of fixture.userIds) {
      await tx.$executeRaw`DELETE FROM public."User" WHERE "id" = ${id}`
    }
    for (const id of fixture.productIds) {
      await tx.$executeRaw`DELETE FROM public."Product" WHERE "id" = ${id}`
    }
    for (const id of fixture.categoryIds) {
      await tx.$executeRaw`DELETE FROM public."Category" WHERE "id" = ${id}`
    }
    for (const id of fixture.storeIds) {
      await tx.$executeRaw`DELETE FROM public."Store" WHERE "id" = ${id}`
    }
    for (const id of fixture.tenantIds) {
      await tx.$executeRaw`DELETE FROM public."Tenant" WHERE "id" = ${id}`
    }
  })
  activeFixtures.delete(fixture)
}

function makeResponse() {
  return {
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
}

async function invokeDelete(deleteAdminCoupon, couponId, storeId) {
  const response = makeResponse()
  let nextError
  await deleteAdminCoupon(
    { params: { id: String(couponId) }, store: { id: storeId } },
    response,
    (error) => { nextError = error },
  )
  return { response, nextError }
}

async function readFixtureState(prisma, fixture) {
  const coupons = await prisma.$queryRaw`
    SELECT "id", "usageCount" FROM public."Coupon" WHERE "id" = ${fixture.couponId}
  `
  const productRestrictions = await prisma.$queryRaw`
    SELECT "id" FROM public."CouponProduct" WHERE "id" = ${fixture.couponProductIds[0]}
  `
  const categoryRestrictions = await prisma.$queryRaw`
    SELECT "id" FROM public."CouponCategory" WHERE "id" = ${fixture.couponCategoryIds[0]}
  `
  const usages = await prisma.$queryRaw`
    SELECT "id" FROM public."CouponUsage" WHERE "couponId" = ${fixture.couponId}
  `
  return { coupons, productRestrictions, categoryRestrictions, usages }
}

function assertRestrictionsPresent(state, expected) {
  assert.equal(state.coupons.length, expected ? 1 : 0)
  assert.equal(state.productRestrictions.length, expected ? 1 : 0)
  assert.equal(state.categoryRestrictions.length, expected ? 1 : 0)
}

async function assertEmptyTestTables(prisma) {
  const counts = await prisma.$queryRaw`
    SELECT 'Tenant'::text AS table_name, count(*)::int AS row_count FROM public."Tenant"
    UNION ALL SELECT 'Store', count(*)::int FROM public."Store"
    UNION ALL SELECT 'User', count(*)::int FROM public."User"
    UNION ALL SELECT 'Order', count(*)::int FROM public."Order"
    UNION ALL SELECT 'Product', count(*)::int FROM public."Product"
    UNION ALL SELECT 'Category', count(*)::int FROM public."Category"
    UNION ALL SELECT 'Coupon', count(*)::int FROM public."Coupon"
    UNION ALL SELECT 'CouponUsage', count(*)::int FROM public."CouponUsage"
    UNION ALL SELECT 'CouponProduct', count(*)::int FROM public."CouponProduct"
    UNION ALL SELECT 'CouponCategory', count(*)::int FROM public."CouponCategory"
  `
  assert.deepEqual(
    counts.map(({ table_name, row_count }) => [table_name, row_count]).sort(([a], [b]) => a.localeCompare(b)),
    EXPECTED_TABLES.map((tableName) => [tableName, 0]).sort(([a], [b]) => a.localeCompare(b)),
  )
}

async function assertNoFailureObjects(prisma) {
  const rows = await prisma.$queryRaw`
    SELECT
      EXISTS (
        SELECT 1
        FROM pg_trigger AS trigger_row
        JOIN pg_class AS relation_row ON relation_row.oid = trigger_row.tgrelid
        JOIN pg_namespace AS namespace_row ON namespace_row.oid = relation_row.relnamespace
        WHERE namespace_row.nspname = 'public'
          AND relation_row.relname = 'Coupon'
          AND trigger_row.tgname::text = ${FAILURE_TRIGGER}
          AND NOT trigger_row.tgisinternal
      ) AS trigger_exists,
      EXISTS (
        SELECT 1
        FROM pg_proc AS function_row
        JOIN pg_namespace AS namespace_row ON namespace_row.oid = function_row.pronamespace
        WHERE namespace_row.nspname = 'public'
          AND function_row.proname::text = ${FAILURE_FUNCTION}
      ) AS function_exists
  `
  assert.equal(rows.length, 1)
  assert.equal(rows[0].trigger_exists, false, 'test trigger must not be stale')
  assert.equal(rows[0].function_exists, false, 'test function must not be stale')
}

async function installFailureObjects(prisma, state) {
  await prisma.$executeRaw`
    CREATE FUNCTION public."coupon_delete_integration_fail_fn"()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $coupon_delete_test$
    BEGIN
      IF OLD."code" LIKE 'CIT-FAIL-%' THEN
        RAISE EXCEPTION 'intentional coupon-delete integration failure';
      END IF;
      RETURN OLD;
    END;
    $coupon_delete_test$
  `
  state.functionCreated = true
  await prisma.$executeRaw`
    CREATE TRIGGER "coupon_delete_integration_fail_trigger"
    BEFORE DELETE ON public."Coupon"
    FOR EACH ROW
    EXECUTE FUNCTION public."coupon_delete_integration_fail_fn"()
  `
  state.triggerCreated = true
}

async function removeFailureObjects(prisma, state) {
  if (state.triggerCreated) {
    await prisma.$executeRaw`
      DROP TRIGGER "coupon_delete_integration_fail_trigger" ON public."Coupon"
    `
    state.triggerCreated = false
  }
  if (state.functionCreated) {
    await prisma.$executeRaw`
      DROP FUNCTION public."coupon_delete_integration_fail_fn"()
    `
    state.functionCreated = false
  }
}

test('deleteAdminCoupon integration against the approved disposable PostgreSQL database', { concurrency: false }, async (t) => {
  const originalEnvironment = snapshotEnvironment()
  const activeFixtures = new Set()
  const failureObjects = { functionCreated: false, triggerCreated: false }
  let prisma
  let preflightPassed = false
  let mainError

  try {
    const parsedUrl = new URL(DATABASE_URL)
    assert.equal(parsedUrl.protocol, 'postgresql:')
    assert.equal(parsedUrl.hostname, '127.0.0.1')
    assert.equal(parsedUrl.port, '55439')
    assert.equal(decodeURIComponent(parsedUrl.pathname.slice(1)), 'coupon_delete_test')
    assert.equal(parsedUrl.username, 'coupon_test_runner')
    assert.equal(parsedUrl.password, '')
    assert.equal(parsedUrl.searchParams.get('schema'), 'public')
    await access(PGPASSFILE, fsConstants.R_OK)

    process.env.DATABASE_URL = DATABASE_URL
    delete process.env.PGPASSWORD
    process.env.PGPASSFILE = PGPASSFILE

    if (globalThis.prisma) {
      throw new Error('Refusing to reuse a Prisma client initialized before the test allowlist')
    }

    t.mock.module('dotenv', {
      exports: { default: { config: () => ({}) } },
    })

    const { deleteAdminCoupon } = await import('../controllers/adminController.js')
    ;({ default: prisma } = await import('../lib/prisma.js'))
    assert.ok(prisma.coupon, 'generated Prisma client must expose Coupon')

    const identityRows = await prisma.$queryRaw`
      SELECT
        current_database()::text AS database_name,
        current_user::text AS role_name,
        current_setting('server_version') AS server_version,
        current_setting('port') AS port,
        host(inet_server_addr()) AS server_address,
        current_schema() AS schema_name,
        pg_get_userbyid(database_row.datdba) AS database_owner
      FROM pg_database AS database_row
      WHERE database_row.datname = current_database()
    `
    assert.equal(identityRows.length, 1)
    assert.deepEqual(identityRows[0], {
      database_name: 'coupon_delete_test',
      role_name: 'coupon_test_runner',
      server_version: '16.14',
      port: '55439',
      server_address: '127.0.0.1',
      schema_name: 'public',
      database_owner: 'coupon_test_runner',
    })

    const roleRows = await prisma.$queryRaw`
      SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
      FROM pg_roles
      WHERE rolname = current_user
    `
    assert.equal(roleRows.length, 1)
    assert.deepEqual(roleRows[0], {
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
    })

    const tableRows = await prisma.$queryRaw`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    `
    assert.deepEqual(
      tableRows.map(({ table_name }) => table_name).sort(),
      [...EXPECTED_TABLES].sort(),
      'public schema must contain exactly the ten approved test tables',
    )
    await assertEmptyTestTables(prisma)
    await assertNoFailureObjects(prisma)
    preflightPassed = true

    await t.test('A. deletes an unused coupon and both restriction rows', async () => {
      const fixture = await createFixture(prisma, activeFixtures)
      try {
        const result = await invokeDelete(deleteAdminCoupon, fixture.couponId, fixture.primaryStoreId)
        assert.equal(result.nextError, undefined)
        assert.equal(result.response.statusCode, 200)
        assert.deepEqual(result.response.body, { message: 'Coupon deleted successfully' })
        const state = await readFixtureState(prisma, fixture)
        assertRestrictionsPresent(state, false)
        assert.equal(state.usages.length, 0)
      } finally {
        await cleanupFixture(prisma, activeFixtures, fixture)
      }
    })

    await t.test('B. preserves a coupon with positive usageCount and no usage row', async () => {
      const fixture = await createFixture(prisma, activeFixtures, { usageCount: 1 })
      try {
        const result = await invokeDelete(deleteAdminCoupon, fixture.couponId, fixture.primaryStoreId)
        assert.equal(result.response.statusCode, 409)
        assert.match(result.nextError?.message ?? '', /usage history/i)
        const state = await readFixtureState(prisma, fixture)
        assertRestrictionsPresent(state, true)
        assert.equal(state.coupons[0].usageCount, 1)
        assert.equal(state.usages.length, 0)
      } finally {
        await cleanupFixture(prisma, activeFixtures, fixture)
      }
    })

    await t.test('C. preserves a coupon with a CouponUsage row and zero usageCount', async () => {
      const fixture = await createFixture(prisma, activeFixtures, { withUsage: true })
      try {
        const result = await invokeDelete(deleteAdminCoupon, fixture.couponId, fixture.primaryStoreId)
        assert.equal(result.response.statusCode, 409)
        assert.match(result.nextError?.message ?? '', /usage history/i)
        const state = await readFixtureState(prisma, fixture)
        assertRestrictionsPresent(state, true)
        assert.equal(state.coupons[0].usageCount, 0)
        assert.equal(state.usages.length, 1)
        assert.equal(Number(state.usages[0].id), fixture.usageIds[0])
      } finally {
        await cleanupFixture(prisma, activeFixtures, fixture)
      }
    })

    await t.test('D. returns not found for a coupon scoped to another store', async () => {
      const fixture = await createFixture(prisma, activeFixtures, { withOtherStore: true })
      try {
        const result = await invokeDelete(deleteAdminCoupon, fixture.couponId, fixture.otherStoreId)
        assert.equal(result.response.statusCode, 404)
        assert.match(result.nextError?.message ?? '', /coupon not found/i)
        const state = await readFixtureState(prisma, fixture)
        assertRestrictionsPresent(state, true)
        assert.equal(state.usages.length, 0)
      } finally {
        await cleanupFixture(prisma, activeFixtures, fixture)
      }
    })

    await t.test('E. rolls back restriction deletion when coupon deletion fails', async () => {
      let fixture
      let cleanupError
      try {
        fixture = await createFixture(prisma, activeFixtures, { failOnCouponDelete: true })
        await installFailureObjects(prisma, failureObjects)

        const result = await invokeDelete(deleteAdminCoupon, fixture.couponId, fixture.primaryStoreId)
        assert.ok(result.nextError, 'controller should forward the trigger error to next')
        assert.match(String(result.nextError), /intentional coupon-delete integration failure/i)
        assert.equal(result.response.body, undefined)

        const state = await readFixtureState(prisma, fixture)
        assertRestrictionsPresent(state, true)
        assert.equal(state.usages.length, 0)
      } finally {
        try {
          await removeFailureObjects(prisma, failureObjects)
        } catch (error) {
          cleanupError = error
        }
        try {
          if (fixture) await cleanupFixture(prisma, activeFixtures, fixture)
        } catch (error) {
          cleanupError ??= error
        }
        if (cleanupError) throw cleanupError
      }
    })
  } catch (error) {
    mainError = error
  }

  const cleanupErrors = []
  if (preflightPassed && prisma) {
    try {
      await removeFailureObjects(prisma, failureObjects)
    } catch (error) {
      cleanupErrors.push(error)
    }
    for (const fixture of [...activeFixtures]) {
      try {
        await cleanupFixture(prisma, activeFixtures, fixture)
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    try {
      await assertEmptyTestTables(prisma)
      await assertNoFailureObjects(prisma)
    } catch (error) {
      cleanupErrors.push(error)
    }
  }

  if (prisma) {
    try {
      await prisma.$disconnect()
    } catch (error) {
      cleanupErrors.push(error)
    }
  }
  restoreEnvironment(originalEnvironment)

  if (mainError && cleanupErrors.length) {
    throw new AggregateError([mainError, ...cleanupErrors], 'Integration test and cleanup failed')
  }
  if (mainError) throw mainError
  if (cleanupErrors.length) {
    throw new AggregateError(cleanupErrors, 'Integration test cleanup or final verification failed')
  }
})

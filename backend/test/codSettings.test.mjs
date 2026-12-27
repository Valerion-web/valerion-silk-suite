import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mock, test } from "node:test";

const stores = new Map([
  [8, { id: 8, codEnabled: false }],
  [9, { id: 9, codEnabled: false }],
]);
const prismaFacade = {
  store: {
    findUnique: async ({ where }) => {
      const store = stores.get(where.id);
      return store ? { codEnabled: store.codEnabled } : null;
    },
    update: async ({ where, data }) => {
      const store = stores.get(where.id);
      if (!store) throw new Error("Store not found");
      Object.assign(store, data);
      return { codEnabled: store.codEnabled };
    },
  },
  shipment: {},
  shipmentOperation: {},
  shipmentManifest: {},
};

mock.module(new URL("../lib/prisma.js", import.meta.url).href, {
  defaultExport: prismaFacade,
  namedExports: { prisma: prismaFacade },
});
mock.module(new URL("../services/shipmentOperations.js", import.meta.url).href, {
  namedExports: { createShipmentOperationsService: () => ({}) },
});
mock.module(new URL("../services/adminShipmentManagement.js", import.meta.url).href, {
  namedExports: {
    createAbandonedShipmentWorkerLeaseReleaseHandler: () => async () => {},
    createAdminShipmentOperationsHandler: () => async () => {},
    createAdminShipmentReconciliationHandler: () => async () => {},
  },
});
mock.module(new URL("../services/adminCodPaymentLifecycle.js", import.meta.url).href, {
  namedExports: {
    cancelOrderWithCodPayment: async () => {},
    createAdminCodCollectionHandler: () => async () => {},
  },
});

const { getAdminSettings, updateAdminSettings } = await import("../controllers/adminController.js");
const { getStorefrontConfiguration } = await import("../controllers/storefrontController.js");
const { requireSuperAdmin } = await import("../middleware/authMiddleware.js");

const makeResponse = () => ({
  statusCode: 200,
  body: null,
  headers: { vary: "Origin" },
  status(code) {
    this.statusCode = code;
    return this;
  },
  set(name, value) {
    this.headers[name.toLowerCase()] = value;
    return this;
  },
  vary(value) {
    const values = this.headers.vary.split(",").map((entry) => entry.trim().toLowerCase());
    if (!values.includes(value.toLowerCase())) values.push(value.toLowerCase());
    this.headers.vary = values.join(", ");
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const invoke = async (handler, request) => {
  const response = makeResponse();
  let nextError = null;
  await handler(request, response, (error) => {
    nextError = error;
  });
  return { response, nextError };
};

test("store COD setting defaults disabled and admin changes persist only to the selected store", async () => {
  stores.set(8, { id: 8, codEnabled: false });
  stores.set(9, { id: 9, codEnabled: false });

  const initial = await invoke(getAdminSettings, { store: { id: 8 } });
  assert.equal(initial.response.body.codEnabled, false);

  const enabled = await invoke(updateAdminSettings, {
    store: { id: 8 },
    body: { codEnabled: true },
  });
  assert.equal(enabled.nextError, null);
  assert.equal(enabled.response.body.codEnabled, true);

  const otherStore = await invoke(getAdminSettings, { store: { id: 9 } });
  assert.equal(otherStore.response.body.codEnabled, false);

  const enabledOtherStore = await invoke(updateAdminSettings, {
    store: { id: 9 },
    body: { codEnabled: true },
  });
  assert.equal(enabledOtherStore.response.body.codEnabled, true);
  assert.equal(stores.get(8).codEnabled, true);

  const disabled = await invoke(updateAdminSettings, {
    store: { id: 8 },
    body: { codEnabled: false },
  });
  assert.equal(disabled.response.body.codEnabled, false);
  assert.equal(stores.get(9).codEnabled, true);
  assert.equal(
    (await invoke(getAdminSettings, { store: { id: 9 } })).response.body.codEnabled,
    true,
  );
});

test("admin COD setting rejects invalid values and requires a concrete store", async () => {
  const invalid = await invoke(updateAdminSettings, {
    store: { id: 8 },
    body: { codEnabled: "true" },
  });
  assert.equal(invalid.nextError.statusCode, 400);
  assert.equal(stores.get(8).codEnabled, false);

  const missingStore = await invoke(updateAdminSettings, { body: { codEnabled: true } });
  assert.equal(missingStore.nextError.statusCode, 409);
});

test("admin settings mutation retains SUPER_ADMIN authorization and concrete-store scope", async () => {
  const routes = await readFile(new URL("../routes/adminRoutes.js", import.meta.url), "utf8");
  assert.match(routes, /router\.use\(protectAdmin,\s*requireAdmin\)/);
  assert.match(routes, /\.put\(requireSuperAdmin,\s*requireConcreteStore,\s*updateAdminSettings\)/);
});

test("a non-SUPER_ADMIN cannot proceed to update COD availability", () => {
  stores.set(8, { id: 8, codEnabled: false });
  const response = makeResponse();
  let nextError = null;
  let downstreamCalls = 0;

  requireSuperAdmin({ adminContext: { role: "ADMIN" } }, response, (error) => {
    downstreamCalls += 1;
    nextError = error;
  });

  assert.equal(response.statusCode, 403);
  assert.match(nextError.message, /SUPER_ADMIN access required/);
  assert.equal(downstreamCalls, 1);
  assert.equal(stores.get(8).codEnabled, false);
});

test("public storefront configuration returns only the selected store COD flag", async () => {
  stores.set(8, { id: 8, codEnabled: false });
  stores.set(9, { id: 9, codEnabled: true });
  const storeA = await invoke(getStorefrontConfiguration, { store: { id: 8 } });
  const storeB = await invoke(getStorefrontConfiguration, { store: { id: 9 } });
  assert.equal(storeA.nextError, null);
  assert.deepEqual(storeA.response.body, { codEnabled: false });
  assert.deepEqual(storeB.response.body, { codEnabled: true });
  assert.equal(storeA.response.headers["cache-control"], "no-store");
  assert.equal(storeB.response.headers["cache-control"], "no-store");
  assert.match(storeA.response.headers.vary, /x-store-slug/i);
  assert.match(storeB.response.headers.vary, /x-store-slug/i);
  assert.match(storeA.response.headers.vary, /origin/i);

  const noStore = await invoke(getStorefrontConfiguration, {});
  assert.equal(noStore.nextError.statusCode, 409);

  const route = await readFile(new URL("../routes/storefrontRoutes.js", import.meta.url), "utf8");
  const server = await readFile(new URL("../server.js", import.meta.url), "utf8");
  const storeMiddleware = await readFile(
    new URL("../middleware/storeMiddleware.js", import.meta.url),
    "utf8",
  );
  const storefrontApi = await readFile(new URL("../../src/lib/api.ts", import.meta.url), "utf8");
  assert.match(route, /router\.get\(["']\/config["'],\s*getStorefrontConfiguration\)/);
  assert.match(server, /app\.use\(["']\/api\/storefront["'],\s*storefrontRoutes\)/);
  assert.match(server, /app\.use\('\/api',\s*resolveStore\)/);
  assert.match(storeMiddleware, /req\.get\('x-store-slug'\)/);
  assert.match(storefrontApi, /result\.set\("x-store-slug",\s*storeSlug\)/);
});

test("checkout hides COD unless enabled, fails closed, and keeps Razorpay independent", async () => {
  const source = await readFile(new URL("../../src/routes/checkout.tsx", import.meta.url), "utf8");
  assert.match(source, /apiFetch\("\/api\/storefront\/config"/);
  assert.match(source, /typeof data\?\.codEnabled !== "boolean"/);
  assert.match(
    source,
    /catch \(error\) \{[\s\S]*?setCodEnabled\(false\)[\s\S]*?setPay\(\(current\) => \(current === "cod" \? "razorpay" : current\)\)/,
  );
  assert.match(
    source,
    /const visiblePaymentMethods = codEnabled[\s\S]*?PAYMENT_METHODS\.filter\(\(method\) => method\.id !== "cod"\)/,
  );
  assert.match(source, /\{visiblePaymentMethods\.map\(\(m\) => \{/);
  assert.match(
    source,
    /m\.id === "razorpay"\s*\? Boolean\(razorpayKeyId\) \|\| Boolean\(razorpayPending\?\.verification\)/,
  );
  assert.match(source, /const \[pay, setPay\] = useState\("razorpay"\)/);
});

test("Prisma Store COD setting uses a false database default and additive migration", async () => {
  const schema = await readFile(new URL("../prisma/schema.prisma", import.meta.url), "utf8");
  const migration = await readFile(
    new URL(
      "../prisma/migrations/20261227000000_add_store_cod_enabled/migration.sql",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(schema, /codEnabled\s+Boolean\s+@default\(false\)/);
  assert.match(
    migration,
    /ALTER TABLE "Store"[\s\S]*ADD COLUMN "codEnabled" BOOLEAN NOT NULL DEFAULT false/,
  );
  assert.doesNotMatch(migration, /\b(UPDATE|DELETE|DROP)\b/i);
});

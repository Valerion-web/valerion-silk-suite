import prisma from "../lib/prisma.js";

export const getStorefrontConfiguration = async (req, res, next) => {
  try {
    if (!req.store) {
      const error = new Error("A concrete store context is required");
      error.statusCode = 409;
      throw error;
    }

    const store = await prisma.store.findUnique({
      where: { id: req.store.id },
      select: { codEnabled: true },
    });
    if (!store) {
      const error = new Error("Store not found");
      error.statusCode = 404;
      throw error;
    }

    res.set("Cache-Control", "no-store");
    res.vary("x-store-slug");
    res.json({ codEnabled: store.codEnabled });
  } catch (error) {
    next(error);
  }
};

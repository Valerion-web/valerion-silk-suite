DO $$
DECLARE
    checkout_snapshot_type TEXT;
    checkout_snapshot_nullable BOOLEAN;
BEGIN
    SELECT format_type(attribute.atttypid, attribute.atttypmod),
           NOT attribute.attnotnull
    INTO checkout_snapshot_type, checkout_snapshot_nullable
    FROM pg_attribute AS attribute
    WHERE attribute.attrelid = to_regclass('"Order"')
      AND attribute.attname = 'checkoutSnapshot'
      AND attribute.attnum > 0
      AND NOT attribute.attisdropped;

    IF NOT FOUND THEN
        ALTER TABLE "Order" ADD COLUMN "checkoutSnapshot" JSONB;
    ELSIF checkout_snapshot_type <> 'jsonb' OR NOT checkout_snapshot_nullable THEN
        RAISE EXCEPTION
            'Order.checkoutSnapshot must be nullable JSONB (found type %, nullable %)',
            checkout_snapshot_type,
            checkout_snapshot_nullable;
    END IF;
END
$$;

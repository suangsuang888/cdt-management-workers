-- 0004: per-product breakdown of the account monthly bill (QueryBillOverview).
-- JSON array of {product, amount}, largest first; answers "what is the
-- account total made of" without another BSS call.
ALTER TABLE servers ADD COLUMN account_bill_detail TEXT;

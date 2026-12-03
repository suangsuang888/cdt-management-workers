-- 0003: account-level monthly bill (QueryBillOverview total) per server.
-- The instance bill (monthly_cost, DescribeInstanceBill) only covers the
-- instance itself; the account total covers every product under the same
-- Aliyun account (CDT traffic, disks, EIP, ...), so the panel's "当月费用"
-- can read far lower than the real monthly bill.
ALTER TABLE servers ADD COLUMN account_monthly_cost REAL;

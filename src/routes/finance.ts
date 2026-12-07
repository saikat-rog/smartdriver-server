import { Router, Response } from 'express';
import { db } from '../db.js';
import { AuthenticatedRequest, requireDriverAuth } from '../middleware/auth.js';
import { cashfreeConfigured, cashfreeCheckoutMode, createCashfreeOrder, VEHICLE_DOWN_PAYMENT, verifyAndSettleOrder } from '../services/cashfree.js';

export const financeRouter = Router();
financeRouter.use(requireDriverAuth);

const vehicleCategories = new Set(['Tata Ace', 'Two Wheeler', 'Mahindra Treo', '3 Wheeler', 'Pickup Truck', 'Heavy Truck', 'Dumper Truck', 'Commercial Car', 'Travel Car', 'JCB', 'Excavator / Poclain']);
const lenders = new Set(['HDFC Bank', 'State Bank of India', 'ICICI Bank']);
const stateCodes = new Set(['AP', 'AR', 'AS', 'BR', 'CG', 'GA', 'GJ', 'HR', 'HP', 'JH', 'KA', 'KL', 'MP', 'MH', 'MN', 'ML', 'MZ', 'NL', 'OR', 'PB', 'RJ', 'SK', 'TN', 'TG', 'TR', 'UP', 'UK', 'WB', 'AN', 'CH', 'DN', 'DL', 'JK', 'LA', 'LD', 'PY']);
const incomeRanges = new Set(['under-15000', '15000-24999', '25000-49999', '50000-74999', '75000-99999', '100000-plus']);
const requestKeyPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function applicationDetails(body: Record<string, unknown>) {
  const { city, state_code, monthly_income, monthly_income_range, loan_amount, tenure_months, consent } = body;
  const range = typeof monthly_income_range === 'string' && incomeRanges.has(monthly_income_range)
    ? monthly_income_range : null;
  const exactIncome = monthly_income_range === undefined && typeof monthly_income === 'number'
    && Number.isSafeInteger(monthly_income) && monthly_income >= 1 && monthly_income <= 10_000_000
    ? monthly_income : null;
  const state = typeof state_code === 'string' && stateCodes.has(state_code) ? state_code : null;
  const legacyCity = state_code === undefined && typeof city === 'string' && city.trim().length >= 2 && city.trim().length <= 100
    ? city.trim() : null;
  if ((!state && !legacyCity)
      || (!range && exactIncome === null)
      || typeof loan_amount !== 'number' || !Number.isSafeInteger(loan_amount) || loan_amount < 1 || loan_amount > 50_000_000
      || typeof tenure_months !== 'number' || ![24, 36, 48, 60, 72].includes(tenure_months)
      || consent !== true) return null;

  // Zero is the legacy NOT NULL column's marker for an income range.
  return [legacyCity, state, exactIncome ?? 0, range, loan_amount, tenure_months] as const;
}

financeRouter.post('/', (req: AuthenticatedRequest, res: Response): void => {
  const { request_key, vehicle_name, lender } = req.body ?? {};
  const driver = req.driver!;
  const details = applicationDetails(req.body ?? {});
  if (typeof request_key !== 'string' || !requestKeyPattern.test(request_key) || request_key !== request_key.toLowerCase()
      || !vehicleCategories.has(vehicle_name) || !lenders.has(lender) || !details) {
    res.status(400).json({ success: false, message: 'Check your application details and contact consent.' });
    return;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = findCurrentDeposit(driver.id);
    if (existing) {
      db.exec('COMMIT');
      res.set('Cache-Control', 'no-store').json({ success: true, application_id: existing.id });
      return;
    }
    const inserted = db.prepare(`
      INSERT INTO vehicle_finance_applications
        (driver_id, request_key, name, phone, vehicle_name, lender, city, state_code, monthly_income, monthly_income_range, loan_amount, tenure_months)
      VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, ''), ?, ?, ?, ?, ?)
      ON CONFLICT(request_key) DO NOTHING
    `).run(driver.id, request_key, driver.name, driver.phone, vehicle_name, lender, ...details);
    if (inserted.changes) {
      db.prepare('INSERT INTO vehicle_purchase_deposits (application_id) VALUES (?)').run(inserted.lastInsertRowid);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const application = db.prepare(`
    SELECT a.id FROM vehicle_finance_applications a
    JOIN vehicle_purchase_deposits d ON d.application_id = a.id
    WHERE a.request_key = ? AND a.driver_id = ?
  `).get(request_key, driver.id);
  if (!application) {
    res.status(409).json({ success: false, message: 'Could not save this application.' });
    return;
  }
  res.set('Cache-Control', 'no-store').json({ success: true, application_id: application.id });
});

const depositQuery = `
  SELECT a.id, a.name, a.phone, a.vehicle_name, a.lender, a.city, a.state_code, NULLIF(a.monthly_income, 0) AS monthly_income, a.monthly_income_range, a.loan_amount, a.tenure_months, a.request_key,
         d.order_id, d.checkout_mode,
         p.order_status
  FROM vehicle_finance_applications a
  JOIN vehicle_purchase_deposits d ON d.application_id = a.id
  LEFT JOIN payments p ON p.order_id = d.order_id AND p.order_type = 'vehicle_down_payment'
`;

type Deposit = {
  id: number; name: string; phone: string; vehicle_name: string; lender: string; request_key: string;
  city: string; state_code: string | null; monthly_income: number | null; monthly_income_range: string | null; loan_amount: number; tenure_months: number;
  order_id: string | null; checkout_mode: 'production' | 'sandbox' | null; order_status: string | null;
};

function findCurrentDeposit(driverId: number): Deposit | undefined {
  return db.prepare(depositQuery + `
    WHERE a.driver_id = ?
    ORDER BY CASE WHEN p.order_status = 'PAID' THEN 0
                  WHEN d.order_id IS NOT NULL AND COALESCE(p.order_status, 'ACTIVE') = 'ACTIVE' THEN 1
                  ELSE 2 END, a.id DESC
    LIMIT 1
  `).get(driverId) as Deposit | undefined;
}

function findDeposit(req: AuthenticatedRequest): Deposit | undefined {
  const current = findCurrentDeposit(req.driver!.id);
  return current?.id === Number(req.params.id) ? current : undefined;
}

function publicDeposit(deposit: Deposit) {
  return {
    id: deposit.id,
    vehicle_name: deposit.vehicle_name,
    lender: deposit.lender,
    name: deposit.name,
    phone: deposit.phone,
    city: deposit.city,
    state_code: deposit.state_code,
    monthly_income: deposit.monthly_income,
    monthly_income_range: deposit.monthly_income_range,
    loan_amount: deposit.loan_amount,
    tenure_months: deposit.tenure_months,
    down_payment: VEHICLE_DOWN_PAYMENT,
    order_status: deposit.order_status,
    has_order: Boolean(deposit.order_id),
    checkout_mode: deposit.checkout_mode ?? cashfreeCheckoutMode,
  };
}

financeRouter.get('/', (req: AuthenticatedRequest, res: Response): void => {
  const deposit = findCurrentDeposit(req.driver!.id);
  res.set('Cache-Control', 'no-store').json({ success: true, deposit: deposit ? publicDeposit(deposit) : null });
});

financeRouter.get('/:id', (req: AuthenticatedRequest, res: Response): void => {
  const deposit = findDeposit(req);
  if (!deposit) {
    res.status(404).json({ success: false, message: 'Vehicle purchase application not found.' });
    return;
  }
  res.set('Cache-Control', 'no-store').json({ success: true, deposit: publicDeposit(deposit) });
});

financeRouter.patch('/:id', (req: AuthenticatedRequest, res: Response): void => {
  const deposit = findDeposit(req);
  if (!deposit) {
    res.status(404).json({ success: false, message: 'Vehicle purchase application not found.' });
    return;
  }
  const details = applicationDetails(req.body ?? {});
  const vehicle = req.body?.vehicle_name ?? deposit.vehicle_name;
  if (vehicle !== deposit.vehicle_name && !vehicleCategories.has(vehicle)) {
    res.status(400).json({ success: false, message: 'Choose a vehicle from the available options.' });
    return;
  }
  if (!details) {
    res.status(400).json({ success: false, message: 'Check your application details and contact consent.' });
    return;
  }
  const saved = db.prepare(`
    UPDATE vehicle_finance_applications
    SET vehicle_name = ?, city = COALESCE(?, city), state_code = COALESCE(?, state_code), monthly_income = ?, monthly_income_range = ?, loan_amount = ?, tenure_months = ?
    WHERE id = ? AND driver_id = ? AND NOT EXISTS (
      SELECT 1 FROM vehicle_purchase_deposits d
      JOIN payments p ON p.order_id = d.order_id
      WHERE d.application_id = ? AND p.order_type = 'vehicle_down_payment' AND p.order_status = 'PAID'
    )
  `).run(vehicle, ...details, deposit.id, req.driver!.id, deposit.id);
  if (!saved.changes) {
    res.status(409).json({ success: false, message: 'The application can no longer be edited because the booking payment is confirmed.' });
    return;
  }
  const updated = findDeposit(req);
  res.set('Cache-Control', 'no-store').json({ success: true, deposit: updated ? publicDeposit(updated) : null });
});

financeRouter.post('/:id/checkout', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const deposit = findDeposit(req);
  if (!deposit) {
    res.status(404).json({ success: false, message: 'Vehicle purchase application not found.' });
    return;
  }
  if (req.body?.accepted !== true) {
    res.status(409).json({ success: false, message: 'Review and accept the current booking and refund terms.' });
    return;
  }
  if (!cashfreeConfigured || (deposit.checkout_mode && deposit.checkout_mode !== cashfreeCheckoutMode)) {
    res.status(503).json({ success: false, message: 'Checkout is temporarily unavailable.' });
    return;
  }

  const orderId = `SD_VDP_${deposit.request_key.replace(/-/g, '')}`;
  // Reserve the gateway order before contacting Cashfree so retries reuse it.
  const lock = db.prepare(`
    UPDATE vehicle_purchase_deposits SET order_id = ?, checkout_mode = ?
    WHERE application_id = ? AND (order_id IS NULL OR (order_id = ? AND checkout_mode = ?))
  `).run(orderId, cashfreeCheckoutMode, deposit.id, orderId, cashfreeCheckoutMode);
  if (!lock.changes) {
    res.status(409).json({ success: false, message: 'Your booking has changed. Refresh it before paying.' });
    return;
  }

  try {
    const existing = db.prepare('SELECT order_status, payment_session_id FROM payments WHERE order_id = ?').get(orderId);
    if (existing) {
      const payment = await verifyAndSettleOrder(orderId);
      res.set('Cache-Control', 'no-store').json({
        success: true, checkout_mode: cashfreeCheckoutMode, order_status: payment.order_status,
        is_paid: payment.is_paid,
        payment_session_id: payment.order_status === 'ACTIVE' ? existing.payment_session_id : undefined,
      });
      return;
    }
    const order = await createCashfreeOrder({
      driverId: req.driver!.id, name: deposit.name, phone: deposit.phone,
      orderType: 'vehicle_down_payment', financeRequestKey: deposit.request_key,
    });
    res.set('Cache-Control', 'no-store').json({ success: true, checkout_mode: cashfreeCheckoutMode, ...order });
  } catch {
    res.status(502).json({ success: false, message: 'Could not open Cashfree. You can retry the same down payment.' });
  }
});

financeRouter.post('/:id/verify', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const deposit = findDeposit(req);
  if (!deposit?.order_id) {
    res.status(404).json({ success: false, message: 'Vehicle down payment order not found.' });
    return;
  }
  try {
    const { is_paid, order_status } = await verifyAndSettleOrder(deposit.order_id);
    res.set('Cache-Control', 'no-store').json({ success: true, is_paid, order_status });
  } catch {
    res.status(502).json({ success: false, message: 'Payment could not be verified yet. Check again shortly.' });
  }
});

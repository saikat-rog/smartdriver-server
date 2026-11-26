import { Router, Request, Response } from 'express';
import { db, getFeeSettings } from '../db.js';
import { AuthenticatedRequest, requireDriverAuth } from '../middleware/auth.js';
import { documentUpload } from '../middleware/upload.js';
import { createCashfreeOrder, getWalletBalance, verifyAndSettleOrder, verifyWebhookSignature, WALLET_AMOUNTS } from '../services/cashfree.js';

export const driverRouter = Router();

function toPublicDriver(driver: any) {
  if (!driver) return driver;
  const publicDriver = { ...driver };
  delete publicDriver.internal_note;
  return publicDriver;
}

// ==========================================
// 1. Step-by-Step Onboarding Save (Public)
// ==========================================
driverRouter.post('/save-step', (req: Request, res: Response): void => {
  try {
    const {
      driverId,
      phone,
      name,
      vehicle_category,
      work_preference,
      step,
      fee_paid,
      fee_amount,
      fee_tx_id,
      subscription_paid,
      subscription_amount,
      subscription_tx_id,
      documents_submitted,
      status,
    } = req.body;

    const cleanPhone = phone ? String(phone).trim().replace(/[^0-9]/g, '') : null;
    const cleanWorkPreference = work_preference !== undefined && work_preference !== null
      ? String(work_preference).trim().toLowerCase()
      : null;
    if (cleanWorkPreference && !['monthly', 'daily'].includes(cleanWorkPreference)) {
      res.status(400).json({ success: false, message: 'Work preference must be monthly or daily.' });
      return;
    }
    let existing: any = null;

    // Check if phone matches an existing driver record
    if (cleanPhone && cleanPhone.length > 0) {
      existing = db.prepare('SELECT * FROM drivers WHERE phone = ?').get(cleanPhone);
    }

    // If not matched by phone, but driverId provided, check by ID
    if (!existing && driverId) {
      existing = db.prepare('SELECT * FROM drivers WHERE id = ?').get(Number(driverId));
    }

    if (existing) {
      // Update existing record
      const updatedPhone = cleanPhone || existing.phone;
      const updatedName = name !== undefined && name !== null ? String(name).trim() : existing.name;
      const updatedVehicle = vehicle_category !== undefined && vehicle_category !== null ? String(vehicle_category).trim() : existing.vehicle_category;
      const updatedWorkPreference = cleanWorkPreference || existing.work_preference;
      const updatedStep = step !== undefined ? Math.max(Number(step), existing.current_step || 1) : existing.current_step;
      
      const updatedFeePaid = fee_paid !== undefined ? (fee_paid ? 1 : 0) : existing.fee_paid;
      const updatedFeeAmount = fee_amount !== undefined ? Number(fee_amount) : (existing.fee_amount || 3000.0);
      const updatedFeeTx = fee_tx_id !== undefined ? String(fee_tx_id).trim() : existing.fee_tx_id;
      const updatedFeePaidAt = updatedFeePaid && !existing.fee_paid ? new Date().toISOString() : existing.fee_paid_at;

      const updatedSubPaid = subscription_paid !== undefined ? (subscription_paid ? 1 : 0) : existing.subscription_paid;
      const updatedSubAmount = subscription_amount !== undefined ? Number(subscription_amount) : (existing.subscription_amount || 2000.0);
      const updatedSubTx = subscription_tx_id !== undefined ? String(subscription_tx_id).trim() : existing.subscription_tx_id;
      const updatedSubPaidAt = updatedSubPaid && !existing.subscription_paid ? new Date().toISOString() : existing.subscription_paid_at;

      const updatedDocs = documents_submitted !== undefined ? (documents_submitted ? 1 : 0) : existing.documents_submitted;
      const updatedDocsAt = updatedDocs && !existing.documents_submitted ? new Date().toISOString() : existing.documents_submitted_at;

      let updatedStatus = existing.status;
      if (status) {
        updatedStatus = status;
      } else if (updatedDocs === 1) {
        updatedStatus = 'under_review';
      }

      const updateStmt = db.prepare(`
        UPDATE drivers
        SET
          phone = ?,
          name = ?,
          vehicle_category = ?,
          work_preference = ?,
          current_step = ?,
          fee_paid = ?,
          fee_amount = ?,
          fee_tx_id = ?,
          fee_paid_at = ?,
          subscription_paid = ?,
          subscription_amount = ?,
          subscription_tx_id = ?,
          subscription_paid_at = ?,
          documents_submitted = ?,
          documents_submitted_at = ?,
          status = ?,
          updated_at = datetime('now')
        WHERE id = ?
      `);

      updateStmt.run(
        updatedPhone,
        updatedName,
        updatedVehicle,
        updatedWorkPreference,
        updatedStep,
        updatedFeePaid,
        updatedFeeAmount,
        updatedFeeTx,
        updatedFeePaidAt,
        updatedSubPaid,
        updatedSubAmount,
        updatedSubTx,
        updatedSubPaidAt,
        updatedDocs,
        updatedDocsAt,
        updatedStatus,
        existing.id
      );

      const updatedDriver = db.prepare('SELECT * FROM drivers WHERE id = ?').get(existing.id);

      res.json({
        success: true,
        message: 'Step saved successfully.',
        driverId: existing.id,
        driver: toPublicDriver(updatedDriver),
      });
      return;
    }

    // Do not create partial customer records before a valid mobile number is submitted.
    if (!cleanPhone || cleanPhone.length !== 10) {
      res.status(400).json({
        success: false,
        message: 'A valid 10-digit mobile number is required to create an application.',
      });
      return;
    }

    // Insert new driver record
    const insertStmt = db.prepare(`
      INSERT INTO drivers (
        phone,
        name,
        vehicle_category,
        work_preference,
        current_step,
        fee_paid,
        fee_amount,
        fee_tx_id,
        fee_paid_at,
        subscription_paid,
        subscription_amount,
        subscription_tx_id,
        subscription_paid_at,
        documents_submitted,
        documents_submitted_at,
        status
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?
      )
    `);

    const feePaidVal = fee_paid ? 1 : 0;
    const subPaidVal = subscription_paid ? 1 : 0;
    const docsVal = documents_submitted ? 1 : 0;

    const result = insertStmt.run(
      cleanPhone,
      name ? String(name).trim() : 'Applicant',
      vehicle_category ? String(vehicle_category).trim() : 'tata-ace',
      cleanWorkPreference,
      step ? Number(step) : 1,
      feePaidVal,
      fee_amount ? Number(fee_amount) : 3000.0,
      fee_tx_id ? String(fee_tx_id).trim() : null,
      feePaidVal ? new Date().toISOString() : null,
      subPaidVal,
      subscription_amount ? Number(subscription_amount) : 2000.0,
      subscription_tx_id ? String(subscription_tx_id).trim() : null,
      subPaidVal ? new Date().toISOString() : null,
      docsVal,
      docsVal ? new Date().toISOString() : null,
      status || (docsVal ? 'under_review' : 'draft')
    );

    const newId = Number(result.lastInsertRowid);
    const newDriver = db.prepare('SELECT * FROM drivers WHERE id = ?').get(newId);

    res.status(201).json({
      success: true,
      message: 'Step saved and profile created.',
      driverId: newId,
      driver: toPublicDriver(newDriver),
    });
  } catch (err: any) {
    console.error('Save step error:', err);
    res.status(500).json({ success: false, message: 'Server error saving onboarding step.' });
  }
});

// ==========================================
// 2. Check Application Status by Phone (No Login Needed)
// ==========================================
driverRouter.get('/status-by-phone', (req: Request, res: Response): void => {
  try {
    const phone = req.query.phone as string;
    if (!phone) {
      res.status(400).json({ success: false, message: 'Phone number is required.' });
      return;
    }

    const cleanPhone = phone.trim().replace(/[^0-9]/g, '');
    const findDriver = db.prepare(`
      SELECT
        id, phone, name, vehicle_category, work_preference, status, current_step,
        fee_paid, fee_amount, fee_tx_id, fee_paid_at,
        subscription_paid, subscription_amount, subscription_tx_id, subscription_paid_at,
        documents_submitted, documents_submitted_at,
        admin_notes, created_at, updated_at
      FROM drivers WHERE phone = ?
    `);

    const driver = findDriver.get(cleanPhone) as any;
    if (!driver) {
      res.json({
        success: true,
        found: false,
        message: 'No driver application found for this mobile number.',
      });
      return;
    }

    res.json({
      success: true,
      found: true,
      driver,
    });
  } catch (err: any) {
    console.error('Status check error:', err);
    res.status(500).json({ success: false, message: 'Could not check application status.' });
  }
});

// ==========================================
// 3. Get Driver by ID (Session resume helper)
// ==========================================
driverRouter.get('/by-id/:id', (req: Request, res: Response): void => {
  try {
    const driverId = Number(req.params.id);
    const findDriver = db.prepare(`
      SELECT
        id, phone, name, vehicle_category, work_preference, status, current_step,
        fee_paid, fee_amount, fee_tx_id, fee_paid_at,
        subscription_paid, subscription_amount, subscription_tx_id, subscription_paid_at,
        documents_submitted, documents_submitted_at,
        admin_notes, created_at, updated_at
      FROM drivers WHERE id = ?
    `);

    const driver = findDriver.get(driverId) as any;
    if (!driver) {
      res.status(404).json({ success: false, message: 'Driver application not found.' });
      return;
    }

    res.json({
      success: true,
      found: true,
      driver,
    });
  } catch (err: any) {
    console.error('Get driver by ID error:', err);
    res.status(500).json({ success: false, message: 'Could not fetch driver.' });
  }
});

// ==========================================
// 4. Mark Documents Submitted (Illusion completion)
// ==========================================
driverRouter.post('/submit-documents', (req: Request, res: Response): void => {
  try {
    const { driverId, phone } = req.body;
    const cleanPhone = phone ? String(phone).trim().replace(/[^0-9]/g, '') : null;

    let targetId = driverId ? Number(driverId) : null;
    if (!targetId && cleanPhone) {
      const existing = db.prepare('SELECT id FROM drivers WHERE phone = ?').get(cleanPhone) as any;
      if (existing) targetId = existing.id;
    }

    if (!targetId) {
      res.status(400).json({ success: false, message: 'Driver ID or phone is required.' });
      return;
    }

    const updateDocs = db.prepare(`
      UPDATE drivers
      SET
        documents_submitted = 1,
        documents_submitted_at = datetime('now'),
        status = 'under_review',
        current_step = 7,
        updated_at = datetime('now')
      WHERE id = ?
    `);
    updateDocs.run(targetId);

    const driver = db.prepare('SELECT * FROM drivers WHERE id = ?').get(targetId);

    res.json({
      success: true,
      message: 'Documents marked as submitted. Application is now under review.',
      driver: toPublicDriver(driver),
    });
  } catch (err: any) {
    console.error('Submit documents error:', err);
    res.status(500).json({ success: false, message: 'Failed to record document submission.' });
  }
});

// ==========================================
// Cashfree Payment Gateway Integration
// ==========================================

// Public endpoint to retrieve dynamic fees configured by admin
driverRouter.get('/fee-settings', (_req: Request, res: Response): void => {
  try {
    const fees = getFeeSettings();
    res.json({
      success: true,
      ...fees,
    });
  } catch (err: any) {
    console.error('Fetch fee settings error:', err);
    res.status(500).json({ success: false, registration_fee: 3000, subscription_fee: 2000 });
  }
});

// Create a Cashfree Payment Order (Step 4 Registration Fee ₹3,000 or Step 5 Platform Subscription ₹2,000)
driverRouter.get('/wallet-balance', (req: Request, res: Response): void => {
  const phone = String(req.query.phone || '');
  if (!/^\d{10}$/.test(phone)) {
    res.status(400).json({ success: false, message: 'A valid mobile number is required.' });
    return;
  }
  res.set('Cache-Control', 'no-store').json({ success: true, balance: getWalletBalance(phone) });
});

driverRouter.post('/create-order', async (req: Request, res: Response): Promise<void> => {
  try {
    const { driverId, phone, name, email, order_type, return_url, amount } = req.body;

    if (order_type !== 'registration_fee' && order_type !== 'subscription' && order_type !== 'wallet_recharge') {
      res.status(400).json({
        success: false,
        message: 'Invalid payment type.',
      });
      return;
    }

    const cleanPhone = phone ? String(phone).replace(/\D/g, '').slice(-10) : '';
    if (order_type === 'wallet_recharge' && (!/^\d{10}$/.test(cleanPhone) || !WALLET_AMOUNTS.includes(amount))) {
      res.status(400).json({ success: false, message: 'Choose a valid wallet recharge amount and mobile number.' });
      return;
    }

    let driver: any = null;
    if (driverId && order_type !== 'wallet_recharge') {
      driver = db.prepare('SELECT * FROM drivers WHERE id = ?').get(Number(driverId));
    }
    if (!driver && cleanPhone) {
      driver = db.prepare('SELECT * FROM drivers WHERE phone = ?').get(cleanPhone);
    }

    if (!driver) {
      if (!cleanPhone || cleanPhone.length !== 10) {
        res.status(400).json({
          success: false,
          message: 'Please provide a valid 10-digit mobile number to initiate payment.',
        });
        return;
      }

      // Create draft record so we have a persistent driver id for this transaction
      const defaultStep = order_type === 'subscription' ? 5 : 4;
      const ins = db.prepare(`
        INSERT INTO drivers (phone, name, status, current_step, created_at, updated_at)
        VALUES (?, ?, 'draft', ?, datetime('now'), datetime('now'))
      `).run(cleanPhone, (name && String(name).trim()) || 'Applicant', defaultStep);

      driver = db.prepare('SELECT * FROM drivers WHERE id = ?').get(ins.lastInsertRowid);
    }

    const orderResult = await createCashfreeOrder({
      driverId: driver.id,
      phone: driver.phone || cleanPhone,
      name: driver.name || name,
      email: driver.email || email,
      orderType: order_type,
      returnUrl: order_type === 'wallet_recharge' ? undefined : return_url,
      walletAmount: amount,
    });

    res.json({
      success: true,
      driver_id: driver.id,
      ...orderResult,
    });
  } catch (err: any) {
    console.error('Create Cashfree order error:', err);
    res.status(500).json({
      success: false,
      message: err.message || 'Failed to create payment order with Cashfree.',
    });
  }
});

// Verify payment status with Cashfree and update driver state
driverRouter.post('/verify-payment', async (req: Request, res: Response): Promise<void> => {
  try {
    const { order_id } = req.body;

    if (!order_id) {
      res.status(400).json({ success: false, message: 'order_id is required for verification.' });
      return;
    }

    const result = await verifyAndSettleOrder(String(order_id).trim());

    res.json({
      success: true,
      ...result,
    });
  } catch (err: any) {
    console.error('Verify Cashfree payment error:', err);
    res.status(500).json({
      success: false,
      message: err.message || 'Failed to verify payment status.',
    });
  }
});

// Cashfree Webhook Handler
driverRouter.post('/cashfree-webhook', async (req: Request, res: Response): Promise<void> => {
  try {
    const signature = (req.headers['x-webhook-signature'] as string) || '';
    const timestamp = (req.headers['x-webhook-timestamp'] as string) || '';
    const rawBody = (req as any).rawBody || (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));

    if (!signature || !timestamp) {
      res.status(400).send('Missing webhook headers');
      return;
    }

    const isValid = verifyWebhookSignature(signature, rawBody, timestamp);
    if (!isValid) {
      console.warn('⚠️ Webhook received with INVALID signature.');
      res.status(400).send('Invalid signature');
      return;
    }

    // Acknowledge Cashfree immediately with 200 OK
    res.status(200).send('OK');

    // Process event asynchronously
    const payload = typeof req.body === 'object' ? req.body : JSON.parse(rawBody);
    const eventType = payload.type || payload.event;
    console.log(`🔔 Received Cashfree Webhook: ${eventType}`);

    if (eventType === 'PAYMENT_SUCCESS_WEBHOOK') {
      const orderId = payload.data?.order?.order_id;
      if (orderId) {
        await verifyAndSettleOrder(orderId);
        console.log(`✅ Webhook verified & settled order ${orderId}`);
      }
    }
  } catch (err: any) {
    console.error('Error processing Cashfree webhook:', err);
    if (!res.headersSent) {
      res.status(500).send('Webhook processing error');
    }
  }
});

// ==========================================
// Legacy Authenticated Routes
// ==========================================
driverRouter.get('/me', requireDriverAuth, (req: AuthenticatedRequest, res: Response): void => {
  try {
    const driverId = req.driver!.id;
    const findDriver = db.prepare('SELECT * FROM drivers WHERE id = ?');
    const driver = findDriver.get(driverId) as any;

    if (!driver) {
      res.status(404).json({ success: false, message: 'Driver application not found.' });
      return;
    }

    res.json({
      success: true,
      driver: toPublicDriver(driver),
      documents: [],
    });
  } catch (err: any) {
    console.error('Fetch driver error:', err);
    res.status(500).json({ success: false, message: 'Could not fetch driver profile.' });
  }
});

driverRouter.post('/pay-fee', requireDriverAuth, (req: AuthenticatedRequest, res: Response): void => {
  try {
    const driverId = req.driver!.id;
    const { tx_id } = req.body;

    const cleanTxId = tx_id ? String(tx_id).trim() : 'TXN_SIMULATED';
    const updateFee = db.prepare(`
      UPDATE drivers
      SET fee_paid = 1, fee_amount = 3000.0, fee_tx_id = ?, fee_paid_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `);
    updateFee.run(cleanTxId, driverId);

    res.json({
      success: true,
      message: 'Application fee of ₹3000 recorded successfully.',
      fee_paid: 1,
      fee_tx_id: cleanTxId,
    });
  } catch (err: any) {
    console.error('Record fee error:', err);
    res.status(500).json({ success: false, message: 'Failed to record fee payment.' });
  }
});

driverRouter.post('/upload-document', requireDriverAuth, documentUpload.single('file'), (req: AuthenticatedRequest, res: Response): void => {
  try {
    const driverId = req.driver!.id;
    const { doc_type } = req.body;
    const file = req.file;

    if (!doc_type || !file) {
      res.status(400).json({ success: false, message: 'Please provide document type and file.' });
      return;
    }

    const deleteOld = db.prepare('DELETE FROM driver_documents WHERE driver_id = ? AND doc_type = ?');
    deleteOld.run(driverId, doc_type);

    const insertDoc = db.prepare(`
      INSERT INTO driver_documents (driver_id, doc_type, file_path, original_name, mime_type)
      VALUES (?, ?, ?, ?, ?)
    `);

    insertDoc.run(
      driverId,
      doc_type,
      `/uploads/${file.filename}`,
      file.originalname,
      file.mimetype
    );

    db.prepare("UPDATE drivers SET documents_submitted = 1, documents_submitted_at = datetime('now'), status = 'under_review', updated_at = datetime('now') WHERE id = ?").run(driverId);

    res.json({
      success: true,
      message: `${doc_type.replace('_', ' ').toUpperCase()} recorded!`,
    });
  } catch (err: any) {
    console.error('Upload document error:', err);
    res.status(500).json({ success: false, message: 'Document upload failed.' });
  }
});

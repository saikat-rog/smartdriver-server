import { Router, Request, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { isDriverPin, readDriverPin, saveDriverPin, signDriverPinSession } from '../services/driverPin.js';
import { db } from '../db.js';
import { driverRegistrationUpload } from '../middleware/upload.js';

export const authRouter = Router();

// Check if phone number is already registered / application started
authRouter.get('/check-phone', (req: Request, res: Response): void => {
  try {
    const phone = req.query.phone as string;
    if (!phone) {
      res.status(400).json({ success: false, message: 'Phone number required' });
      return;
    }
    const cleanPhone = phone.trim().replace(/[^0-9]/g, '');
    const checkDriver = db.prepare('SELECT id, name, status FROM drivers WHERE phone = ?');
    const existing = checkDriver.get(cleanPhone) as any;
    if (existing) {
      res.json({
        success: true,
        exists: true,
        message: 'An application with this mobile number already exists.',
        driver: { id: existing.id, name: existing.name, status: existing.status },
      });
      return;
    }
    res.json({ success: true, exists: false });
  } catch (err: any) {
    res.status(500).json({ success: false, message: 'Error checking phone' });
  }
});

// Driver Registration
authRouter.post('/register', (req: Request, res: Response): void => {
  driverRegistrationUpload(req, res, (err) => {
    if (err) {
      res.status(400).json({ success: false, message: err.message || 'File upload error' });
      return;
    }

    let inTransaction = false;
    try {
      const {
        phone,
        pin,
        name,
        email,
        city,
        dob,
        gender,
        address,
        vehicle_category,
        vehicle_model,
        vehicle_number,
        dl_number,
        dl_expiry,
        aadhaar_number,
        pan_number,
        bank_account_name,
        bank_account_number,
        bank_ifsc,
        upi_id,
        fee_tx_id,
      } = req.body;

      // Essential validations
      if (!phone || !isDriverPin(pin) || !name || !city || !vehicle_category || !vehicle_number || !dl_number) {
        res.status(400).json({
          success: false,
          message: 'Please fill all required fields: Name, Phone, Six-digit PIN, City, Vehicle Category, Vehicle Number, and Driving License Number.',
        });
        return;
      }

      const cleanPhone = phone.trim().replace(/[^0-9]/g, '');
      if (cleanPhone.length < 10) {
        res.status(400).json({ success: false, message: 'Please provide a valid 10-digit mobile number.' });
        return;
      }

      // Check existing phone
      const checkDriver = db.prepare('SELECT id FROM drivers WHERE phone = ?');
      const existing = checkDriver.get(cleanPhone);
      if (existing) {
        res.status(409).json({
          success: false,
          message: 'An application with this mobile number already exists. Please log in to check your status.',
        });
        return;
      }

      db.exec('BEGIN IMMEDIATE');
      inTransaction = true;

      const feePaid = fee_tx_id && fee_tx_id.trim().length > 0 ? 1 : 0;
      const feePaidAt = feePaid ? new Date().toISOString() : null;

      const insertDriver = db.prepare(`
        INSERT INTO drivers (
          phone, password_hash, name, email, city, dob, gender, address,
          vehicle_category, vehicle_model, vehicle_number, dl_number, dl_expiry,
          aadhaar_number, pan_number, bank_account_name, bank_account_number,
          bank_ifsc, upi_id, status, fee_paid, fee_amount, fee_tx_id, fee_paid_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, 'submitted', ?, 99.0, ?, ?
        )
      `);

      const result = insertDriver.run(
        cleanPhone,
        null,
        name.trim(),
        email ? email.trim() : null,
        city.trim(),
        dob || null,
        gender || null,
        address ? address.trim() : null,
        vehicle_category.trim(),
        vehicle_model ? vehicle_model.trim() : null,
        vehicle_number.trim().toUpperCase(),
        dl_number.trim().toUpperCase(),
        dl_expiry || null,
        aadhaar_number ? aadhaar_number.trim() : null,
        pan_number ? pan_number.trim().toUpperCase() : null,
        bank_account_name ? bank_account_name.trim() : null,
        bank_account_number ? bank_account_number.trim() : null,
        bank_ifsc ? bank_ifsc.trim().toUpperCase() : null,
        upi_id ? upi_id.trim() : null,
        feePaid,
        fee_tx_id ? fee_tx_id.trim() : null,
        feePaidAt
      );

      const driverId = Number(result.lastInsertRowid);

      // Save documents if any uploaded
      const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
      if (files) {
        const insertDoc = db.prepare(`
          INSERT INTO driver_documents (driver_id, doc_type, file_path, original_name, mime_type)
          VALUES (?, ?, ?, ?, ?)
        `);

        for (const [docType, fileArr] of Object.entries(files)) {
          if (fileArr && fileArr.length > 0) {
            const file = fileArr[0];
            insertDoc.run(
              driverId,
              docType,
              `/uploads/${file.filename}`,
              file.originalname,
              file.mimetype
            );
          }
        }
      }

      saveDriverPin(driverId, pin);
      const token = signDriverPinSession(driverId, cleanPhone, name.trim());
      db.exec('COMMIT');
      inTransaction = false;

      res.status(201).json({
        success: true,
        message: 'Application registered successfully! Welcome to Smart Driver.',
        token,
        driver: {
          id: driverId,
          name: name.trim(),
          phone: cleanPhone,
          city: city.trim(),
          vehicle_category,
          vehicle_number: vehicle_number.trim().toUpperCase(),
          status: 'submitted',
          fee_paid: feePaid,
        },
      });
    } catch (err: any) {
      if (inTransaction) db.exec('ROLLBACK');
      console.error('Registration error:', err);
      res.status(500).json({ success: false, message: 'Server error during registration. Please try again.' });
    }
  });
});

// PIN registration for the step-by-step driver application.
authRouter.post('/register-pin', (req: Request, res: Response): void => {
  const { phone, pin, name, vehicle_category, work_preference } = req.body;
  if (typeof phone !== 'string' || !/^\d{10}$/.test(phone) || !isDriverPin(pin)
    || typeof name !== 'string' || name.trim().length < 2
    || typeof vehicle_category !== 'string' || !vehicle_category.trim()
    || !['monthly', 'daily'].includes(work_preference)) {
    res.status(400).json({ success: false, message: 'Enter valid application details and a six-digit PIN.' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('SELECT id FROM drivers WHERE phone = ?').get(phone)) {
        db.exec('ROLLBACK');
        res.status(409).json({ success: false, message: 'This mobile number already has an application. Log in or contact support for help with your PIN.' });
        return;
      }

      const result = db.prepare(`
        INSERT INTO drivers (phone, name, vehicle_category, work_preference, current_step)
        VALUES (?, ?, ?, ?, 4)
      `).run(phone, name.trim(), vehicle_category.trim(), work_preference);
      const id = Number(result.lastInsertRowid);
      saveDriverPin(id, pin);
      const token = signDriverPinSession(id, phone, name.trim());
      db.exec('COMMIT');
      res.set('Cache-Control', 'no-store').status(201).json({ success: true, token, driverId: id });
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } catch (error) {
    console.error('PIN registration failed:', error);
    res.status(500).json({ success: false, message: 'Could not create your account. Please try again.' });
  }
});

authRouter.post('/login', (req: Request, res: Response): void => {
  const { phone, pin } = req.body;
  if (typeof phone !== 'string' || !/^\d{10}$/.test(phone) || !isDriverPin(pin)) {
    res.status(400).json({ success: false, message: 'Enter your 10-digit mobile number and six-digit PIN.' });
    return;
  }

  try {
    const driver = db.prepare(`
      SELECT d.id, d.name, d.status, d.documents_submitted, p.encrypted_pin, p.failed_attempts, p.retry_after
      FROM drivers d JOIN driver_pins p ON p.driver_id = d.id WHERE d.phone = ?
    `).get(phone) as {
      id: number; name: string; status: string; documents_submitted: number;
      encrypted_pin: Uint8Array; failed_attempts: number; retry_after: number;
    } | undefined;
    const now = Date.now();
    if (driver && driver.failed_attempts >= 5 && driver.retry_after > now) {
      res.status(429).json({ success: false, message: 'Too many PIN attempts. Try again in 15 minutes.' });
      return;
    }

    if (!driver || !timingSafeEqual(Buffer.from(pin), Buffer.from(readDriverPin(driver.id, driver.encrypted_pin)))) {
      if (driver) {
        const attempts = driver.retry_after > now ? driver.failed_attempts + 1 : 1;
        db.prepare('UPDATE driver_pins SET failed_attempts = ?, retry_after = ? WHERE driver_id = ?')
          .run(attempts, now + 15 * 60 * 1000, driver.id);
      }
      res.status(401).json({ success: false, message: 'Mobile number or PIN is incorrect. Contact support if you need help with your PIN.' });
      return;
    }

    const token = signDriverPinSession(driver.id, phone, driver.name);
    db.prepare('UPDATE driver_pins SET failed_attempts = 0, retry_after = 0 WHERE driver_id = ?').run(driver.id);
    res.set('Cache-Control', 'no-store').json({
      success: true, token, driverId: driver.id,
      needsDocuments: driver.status === 'draft' && !driver.documents_submitted,
    });
  } catch (error) {
    console.error('PIN login failed:', error);
    res.status(500).json({ success: false, message: 'Could not sign in. Please try again.' });
  }
});

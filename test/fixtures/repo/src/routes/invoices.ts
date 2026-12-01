// SPDX-License-Identifier: MIT
import { Router } from 'express';
import { getInvoice, listInvoices } from '../services/invoices.js';
import { logger } from '../lib/logger.js';

export const invoices = Router();

invoices.get('/', async (_req, res) => {
  res.json(await listInvoices());
});

invoices.get('/:id', async (req, res) => {
  const invoice = await getInvoice(req.params.id);
  if (!invoice) return res.status(404).json({ error: 'not found' });
  logger.info({ id: invoice.id }, 'invoice fetched');
  res.json(invoice);
});

// SPDX-License-Identifier: MIT
import PDFDocument from 'pdfkit';
import type { Invoice } from '../services/invoices.js';

export async function renderInvoicePdf(invoice: Invoice): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4' });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  doc.text(`Invoice ${invoice.number}`, { align: 'right' });
  doc.text(`Total: ${invoice.currency} ${invoice.total.toFixed(2)}`);
  doc.end();
  return new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
}

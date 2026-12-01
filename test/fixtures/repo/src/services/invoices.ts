// SPDX-License-Identifier: MIT
import { prisma } from '../lib/db.js';

export interface Invoice {
  id: string;
  number: string;
  total: number;
  currency: string;
}

export async function listInvoices(): Promise<Invoice[]> {
  return prisma.invoice.findMany({ orderBy: { createdAt: 'desc' } });
}

export async function getInvoice(id: string): Promise<Invoice | null> {
  return prisma.invoice.findUnique({ where: { id } });
}

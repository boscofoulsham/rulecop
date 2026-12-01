// SPDX-License-Identifier: MIT
import express from 'express';
import { invoices } from './routes/invoices.js';
import { logger } from './lib/logger.js';

const app = express();
app.use(express.json());
app.use('/invoices', invoices);

app.listen(3000, () => logger.info('invoice api listening on :3000'));

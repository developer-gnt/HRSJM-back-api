import { registerAs } from '@nestjs/config';

export default registerAs('mail', () => ({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: Number(process.env.SMTP_PORT || 587),
  secure: process.env.SMTP_SECURE === 'true' || Number(process.env.SMTP_PORT) === 465,
  user: process.env.SMTP_USER || '',
  pass: process.env.SMTP_PASS || '',
  from: process.env.MAIL_FROM || process.env.SMTP_FROM || 'thefarooquicollection@gmail.com',
  fromName: process.env.SMTP_FROM_NAME || 'Human Rights And Social Justice Mission (HRSJM)',
  adminRecipient:
    process.env.ADMIN_NOTIFICATION_EMAIL ||
    process.env.PRESIDENT_EMAIL ||
    'president.hrsjm@gmail.com',
}));

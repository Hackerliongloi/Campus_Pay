const sgMail = require('@sendgrid/mail');

const sendEmail = async ({ to, subject, html, text }) => {
  const apiKey = process.env.SENDGRID_API_KEY;

  // Development/Mock fallback if no valid key is provided
  if (!apiKey || apiKey.startsWith('SG.mock') || apiKey === 'SG.your_sendgrid_api_key_here') {
    if (process.env.NODE_ENV === 'production') throw new Error('Email delivery is not configured.');
    console.info('Email delivery skipped in local development.');
    return { mock: true, success: true };
  }

  // Set API Key
  sgMail.setApiKey(apiKey);

  const msg = {
    to,
    from: process.env.FROM_EMAIL || 'noreply@campuspay.com',
    subject,
    text: text || '',
    html: html || '',
    trackingSettings: {
      clickTracking: { enable: false, enableText: false },
      openTracking: { enable: false },
    },
  };

  try {
    await sgMail.send(msg);
    return { mock: false, success: true };
  } catch (error) {
    console.error('SendGrid delivery failed:', error.code || 'unknown error');
    throw new Error('Email could not be sent');
  }
};

module.exports = sendEmail;

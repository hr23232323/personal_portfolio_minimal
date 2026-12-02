import http from 'node:http';
import https from 'node:https';
import { createHash } from 'node:crypto';

const port = Number(process.env.PORT || 8080);
const resendApiKey = process.env.RESEND_API_KEY || '';
const contactToEmail = process.env.CONTACT_TO_EMAIL || '';
const contactFromEmail = process.env.CONTACT_FROM_EMAIL || '';
const gcpProject = process.env.GCP_PROJECT || '';
const firestoreDatabase = process.env.FIRESTORE_DATABASE || 'portfolio';
const dryRun = process.env.RESEND_DRY_RUN === 'true';
const allowedOrigins = new Set(
    (process.env.ALLOWED_ORIGINS || 'https://harshrana.com|https://www.harshrana.com|http://localhost:8080')
        .split('|')
        .map((origin) => origin.trim())
        .filter(Boolean),
);

const maxBodyBytes = 8_192;
const rateLimitWindowMs = 60 * 60 * 1_000;
const rateLimitMax = 5;
const requestCounts = new Map();

function sendJson(response, status, payload, origin = '') {
    if (allowedOrigins.has(origin)) {
        response.setHeader('Access-Control-Allow-Origin', origin);
        response.setHeader('Vary', 'Origin');
    }
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    });
    response.end(JSON.stringify(payload));
}

async function readJson(request) {
    let body = '';

    for await (const chunk of request) {
        body += chunk;
        if (Buffer.byteLength(body) > maxBodyBytes) {
            const error = new Error('Payload too large');
            error.statusCode = 413;
            throw error;
        }
    }

    return JSON.parse(body || '{}');
}

// Cloud Run adds the caller's real address to the end of X-Forwarded-For.
// Anything before it was sent by the caller and can be faked, so only the last entry counts.
function clientIp(request) {
    return (request.headers['x-forwarded-for'] || request.socket.remoteAddress || 'unknown')
        .toString()
        .split(',')
        .pop()
        .trim();
}

function isRateLimited(ip) {
    const now = Date.now();
    const current = requestCounts.get(ip);

    if (!current || now - current.startedAt > rateLimitWindowMs) {
        requestCounts.set(ip, { startedAt: now, count: 1 });
        return false;
    }

    current.count += 1;
    return current.count > rateLimitMax;
}

function cleanSingleLine(value, maxLength) {
    return String(value || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLength);
}

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateSubmission(payload) {
    const name = cleanSingleLine(payload.name, 100);
    const email = cleanSingleLine(payload.email, 254).toLowerCase();
    const message = String(payload.message || '').trim().slice(0, 5_000);
    const companyWebsite = cleanSingleLine(payload.company_website, 200);
    const startedAt = Number(payload.started_at);

    if (companyWebsite) return { trapped: true };
    if (name.length < 2) return { error: 'Please enter your name.' };
    if (!emailPattern.test(email)) return { error: 'Please enter a valid email.' };
    if (message.length < 10) return { error: 'Please add a little more detail.' };
    if (!Number.isFinite(startedAt) || Date.now() - startedAt < 1_000) return { trapped: true };

    return { name, email, message };
}

function validateSubscription(payload) {
    const email = cleanSingleLine(payload.email, 254).toLowerCase();
    const source = cleanSingleLine(payload.source, 200);
    const companyWebsite = cleanSingleLine(payload.company_website, 200);
    const startedAt = Number(payload.started_at);

    if (companyWebsite) return { trapped: true };
    if (!emailPattern.test(email)) return { error: 'Please enter a valid email.' };
    if (!Number.isFinite(startedAt) || Date.now() - startedAt < 1_000) return { trapped: true };

    return { email, source };
}

// Saves the address to Firestore. Returns false when it is already on the list.
async function saveSubscriber({ email, source }) {
    if (dryRun) return true;
    if (!gcpProject) throw new Error('Subscriber store is not configured');

    // Cloud Run hands the service account's token to the running service.
    const tokenResponse = await fetch(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5_000) },
    );
    if (!tokenResponse.ok) throw new Error('Could not get a Google access token');
    const { access_token: token } = await tokenResponse.json();

    // One document per address, so signing up twice changes nothing.
    const id = createHash('sha256').update(email).digest('hex');
    const response = await fetch(
        `https://firestore.googleapis.com/v1/projects/${gcpProject}/databases/${firestoreDatabase}/documents/subscribers?documentId=${id}`,
        {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                fields: {
                    email: { stringValue: email },
                    source: { stringValue: source },
                    subscribedAt: { timestampValue: new Date().toISOString() },
                },
            }),
            signal: AbortSignal.timeout(10_000),
        },
    );

    if (response.status === 409) return false;
    if (!response.ok) {
        console.error('Firestore request failed with status', response.status);
        throw new Error('Could not save the subscriber');
    }
    return true;
}

async function sendEmail({ subject, text, replyTo, tag }) {
    if (dryRun) return;
    if (!resendApiKey || !contactToEmail || !contactFromEmail) {
        throw new Error('Contact service is not configured');
    }

    const body = JSON.stringify({
        from: contactFromEmail,
        to: [contactToEmail],
        reply_to: replyTo,
        subject,
        text,
        tags: [{ name: 'source', value: tag }],
    });

    await new Promise((resolve, reject) => {
        const request = https.request({
            hostname: 'api.resend.com',
            path: '/emails',
            method: 'POST',
            family: 4,
            headers: {
                Authorization: `Bearer ${resendApiKey}`,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
            },
        }, (response) => {
            response.resume();

            if (response.statusCode >= 200 && response.statusCode < 300) {
                resolve();
                return;
            }

            console.error('Resend request failed with status', response.statusCode);
            reject(new Error('Email delivery failed'));
        });

        request.setTimeout(10_000, () => request.destroy(new Error('Resend request timed out')));
        request.on('error', reject);
        request.end(body);
    });
}

const server = http.createServer(async (request, response) => {
    const origin = request.headers.origin || '';
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);

    if (request.method === 'GET' && url.pathname === '/health') {
        return sendJson(response, 200, { ok: true });
    }

    const subscribing = url.pathname === '/subscribe';
    if (url.pathname !== '/contact' && !subscribing) {
        return sendJson(response, 404, { error: 'Not found.' }, origin);
    }

    if (!allowedOrigins.has(origin)) {
        return sendJson(response, 403, { error: 'Origin not allowed.' });
    }

    if (request.method === 'OPTIONS') {
        response.setHeader('Access-Control-Allow-Origin', origin);
        response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        response.setHeader('Access-Control-Max-Age', '86400');
        response.setHeader('Vary', 'Origin');
        response.writeHead(204);
        return response.end();
    }

    if (request.method !== 'POST') {
        return sendJson(response, 405, { error: 'Method not allowed.' }, origin);
    }

    if (!String(request.headers['content-type'] || '').startsWith('application/json')) {
        return sendJson(response, 415, { error: 'Expected JSON.' }, origin);
    }

    if (isRateLimited(clientIp(request))) {
        return sendJson(response, 429, { error: 'Please wait before trying again.' }, origin);
    }

    try {
        const payload = await readJson(request);
        const submission = subscribing ? validateSubscription(payload) : validateSubmission(payload);

        if (submission.trapped) return sendJson(response, 200, { ok: true }, origin);
        if (submission.error) return sendJson(response, 400, { error: submission.error }, origin);

        if (subscribing) {
            const isNew = await saveSubscriber(submission);
            // The reader is on the list either way, so a failed note to Harsh is only logged.
            if (isNew) {
                await sendEmail({
                    subject: `New subscriber: ${submission.email}`,
                    text: `New subscriber\n\nEmail: ${submission.email}\nSigned up on: ${submission.source || 'unknown page'}`,
                    replyTo: submission.email,
                    tag: 'portfolio-subscribe',
                }).catch(() => console.error('New subscriber note failed'));
            }
            return sendJson(response, 200, { ok: true }, origin);
        }

        const { name, email, message } = submission;
        await sendEmail({
            subject: `Portfolio note from ${name}`,
            text: `New portfolio note\n\nName: ${name}\nEmail: ${email}\n\n${message}\n\nSource: harshrana.com`,
            replyTo: email,
            tag: 'portfolio-contact',
        });
        return sendJson(response, 200, { ok: true }, origin);
    } catch (error) {
        const status = error.statusCode || 500;
        if (status === 500) console.error(subscribing ? 'Subscribe request failed' : 'Contact request failed');
        const message = subscribing ? 'Unable to subscribe right now.' : 'Unable to send your note.';
        return sendJson(response, status, { error: message }, origin);
    }
});

server.listen(port, '0.0.0.0', () => {
    console.log(`Contact API listening on port ${port}`);
});

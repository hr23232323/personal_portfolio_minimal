// The subscribe form. It goes after an essay's sign-off, or into [data-subscribe] on the writing page.
// Loaded as a module so these names stay out of the page's other scripts.

// On your own machine it talks to a local copy of the API: PORT=8787 node contact-api/server.mjs
const local = ['localhost', '127.0.0.1'].includes(location.hostname);
const endpoint = local
    ? `http://${location.hostname}:8787/subscribe`
    : 'https://portfolio-contact-ty42wirxla-uc.a.run.app/subscribe';

const form = document.createElement('form');
form.className = 'subscribe';
form.noValidate = true;
form.innerHTML = `
    <label class="subscribe__label" for="subscribe-email">Get the next one by email</label>
    <div class="subscribe__row">
        <input id="subscribe-email" type="email" name="email" placeholder="you@example.com" autocomplete="email" required>
        <button type="submit">Subscribe</button>
    </div>
    <input class="subscribe__trap" type="text" name="company_website" tabindex="-1" autocomplete="off" aria-hidden="true">
    <div class="subscribe__status" role="status"></div>`;

const slot = document.querySelector('[data-subscribe]');
const signoff = document.querySelector('.signoff');
if (slot) slot.append(form);
else if (signoff) signoff.after(form);

const startedAt = Date.now();
const status = form.querySelector('.subscribe__status');
const button = form.querySelector('button');

form.addEventListener('submit', async (event) => {
    event.preventDefault();

    if (!form.email.value.trim() || !form.email.checkValidity()) {
        status.textContent = 'That email doesn’t look right.';
        return;
    }

    button.disabled = true;
    status.textContent = 'Adding you…';

    let response;
    try {
        response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                email: form.email.value.trim(),
                company_website: form.company_website.value,
                started_at: startedAt,
                source: location.pathname,
            }),
        });
    } catch {
        response = null;
    }

    if (response?.ok) {
        form.classList.add('is-done');
        status.textContent = 'You’re on the list. I’ll email you when the next one is up.';
        return;
    }

    const result = await response?.json().catch(() => null);
    status.textContent = result?.error || 'That didn’t go through. Try again in a bit.';
    button.disabled = false;
});

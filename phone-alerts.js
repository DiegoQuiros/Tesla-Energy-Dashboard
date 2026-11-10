// Phone alerts: the 🔕/🔔 button in the Energy Flow header subscribes this device to the
// collector's web-push alerts (PhoneAlertManager.cs): the Powerwall back on the grid and
// ready to go off-grid again, or a car charging while on grid. sw.js shows them.
//
// iPhone: web push only reaches a dashboard opened from its Home Screen icon (iOS 16.4+), so
// in plain Safari the button explains how to add it.
//
// One device only. While nobody has subscribed, push-config.json carries an upload-only URL
// and turning alerts on creates one blob in a private container through it. Once a device
// has subscribed, the collector revokes that URL and publishes null instead: the button then
// shows only on the subscribed device (to turn alerts off) and stays hidden everywhere else.
//
// Lost alerts: iOS can drop a Home Screen app's subscription on the device while Apple keeps
// answering 201 for the old endpoint, so the collector believes every alert went out (10/12:
// 17 accepted, 2 shown). The only sign is on the phone, so the device that subscribed
// remembers it (localStorage) and, if it later finds no subscription while the slot is closed,
// shows a red warning instead of hiding the button. The fix needs the PC: push-reset reopens the slot.

(function () {
    const button = document.getElementById('alertsButton');
    if (!button) return;
    button.hidden = true; // until we know whether this device may use it

    const TAKEN = 'Alerts are already set up on another device.';
    const SUBSCRIBED_KEY = 'phoneAlertsSubscribed'; // this device held the subscription
    const LOST = 'Phone alerts stopped on this device: iOS dropped its subscription, so notifications '
        + 'are no longer reaching it (the collector cannot tell).\n\nTo fix: on the PC, in '
        + 'PowerManagement\\PowerManagement, run\n  dotnet run -- push-reset\nthen close and reopen '
        + 'this app and tap 🔕 Alerts.';
    const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent)
        || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

    let current = null; // this device's PushSubscription, once known
    let lost = false;   // this device was subscribed and no longer is

    // localStorage can throw (private mode, blocked storage); the warning is a convenience.
    function remember(on) {
        try { on ? localStorage.setItem(SUBSCRIBED_KEY, '1') : localStorage.removeItem(SUBSCRIBED_KEY); } catch { }
    }
    const UPLOAD_KEY = 'phoneAlertsUploaded';
    const UPLOAD_GRACE_MS = 30 * 60 * 1000;
    function rememberUpload(endpoint) {
        try { localStorage.setItem(UPLOAD_KEY, JSON.stringify({ endpoint, at: Date.now() })); } catch { }
    }
    function uploadedRecently(endpoint) {
        try {
            const u = JSON.parse(localStorage.getItem(UPLOAD_KEY) || 'null');
            return !!u && u.endpoint === endpoint && Date.now() - u.at < UPLOAD_GRACE_MS;
        } catch { return false; }
    }
    function wasSubscribed() {
        try { return localStorage.getItem(SUBSCRIBED_KEY) === '1'; } catch { return false; }
    }

    function show(on) {
        lost = false;
        button.textContent = on ? '🔔 Alerts on' : '🔕 Alerts';
        button.classList.toggle('on', on);
        button.classList.remove('lost');
        button.title = on
            ? 'Phone alerts are on for this device. Tap to turn them off.'
            : 'Get a notification when the Powerwall is back on the grid';
        button.hidden = false;
    }

    function showLost() {
        lost = true;
        button.textContent = '⚠ Alerts lost';
        button.classList.remove('on');
        button.classList.add('lost');
        button.title = 'This device stopped receiving phone alerts. Tap for how to fix it.';
        button.hidden = false;
    }

    function fromBase64Url(s) {
        const b64 = (s + '='.repeat((4 - s.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/');
        return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    }

    function toBase64Url(buffer) {
        return btoa(String.fromCharCode(...new Uint8Array(buffer)))
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    async function pushConfig() {
        const response = await fetch(PUSH_CONFIG_URL, { cache: 'no-store' });
        if (!response.ok) throw new Error(`push-config.json: HTTP ${response.status}`);
        return response.json();
    }

    // 201 = stored. The upload URL may create but never overwrite, so a subscription stored
    // earlier comes back 403 UnauthorizedBlobOverwrite — success too. A revoked URL (another
    // device got there first) is a 403 with AuthenticationFailed.
    async function upload(subscription, config) {
        const json = subscription.toJSON();
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json.endpoint));
        const name = Array.from(new Uint8Array(digest).slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
        const [container, sas] = config.subscriptionUploadUrl.split('?');
        const response = await fetch(`${container}/${name}.json?${sas}`, {
            method: 'PUT',
            headers: { 'x-ms-blob-type': 'BlockBlob', 'Content-Type': 'application/json', 'If-None-Match': '*' },
            body: JSON.stringify({ endpoint: json.endpoint, keys: json.keys, createdUtc: new Date().toISOString() })
        });
        const code = response.headers.get('x-ms-error-code');
        if (response.ok || response.status === 409 || code === 'UnauthorizedBlobOverwrite') return;
        throw new Error(code === 'AuthenticationFailed' ? TAKEN : `saving the subscription: HTTP ${response.status}`);
    }

    async function enable() {
        // First, straight from the tap: Safari shows the permission prompt only inside a user gesture.
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
            alert('Notifications are blocked for this dashboard. Allow them in Settings → Notifications, then try again.');
            return;
        }
        const [config, registration] = await Promise.all([pushConfig(), navigator.serviceWorker.ready]);
        if (!config.subscriptionUploadUrl) throw new Error(TAKEN);
        // Always start from a fresh subscription. The slot is open only when the collector holds
        // none, so any subscription this device still has is one the push service already
        // dropped (HTTP 410) — Safari keeps it anyway, and re-sending it changes nothing (11/9).
        const old = await registration.pushManager.getSubscription();
        if (old) await old.unsubscribe();
        const subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: fromBase64Url(config.vapidPublicKey)
        });
        await upload(subscription, config);
        current = subscription;
        remember(true);
        rememberUpload(subscription.endpoint);
        show(true);
    }

    async function disable() {
        if (!confirm('Turn off phone alerts on this device? Turning them back on later needs `dotnet run -- push-reset`.')) return;
        await current.unsubscribe();
        // The collector frees the slot the first time the push service reports this one gone.
        current = null;
        remember(false); // turned off on purpose: not "lost"
        button.hidden = true;
    }

    button.addEventListener('click', async () => {
        if (!supported) {
            alert(isIos && !standalone
                ? 'To get alerts on iPhone: tap Share → Add to Home Screen, open the dashboard from that icon, then tap 🔕 Alerts again.'
                : "This browser can't receive push alerts.");
            return;
        }
        if (lost) {
            alert(LOST);
            return;
        }
        button.disabled = true;
        try {
            if (current && Notification.permission === 'granted') await disable();
            else await enable();
        } catch (err) {
            console.error('Phone alerts:', err);
            alert(err.message === TAKEN ? TAKEN : `Couldn't turn alerts on: ${err.message}`);
            if (err.message === TAKEN) button.hidden = true;
        } finally {
            button.disabled = false;
        }
    });

    const configLoaded = pushConfig();

    if (!supported) {
        // Plain Safari on iPhone: offer the Add-to-Home-Screen hint only while the slot is open.
        if (isIos && !standalone)
            configLoaded.then(config => { if (config.subscriptionUploadUrl) show(false); }).catch(() => {});
        return;
    }

    navigator.serviceWorker.register('sw.js')
        .then(() => navigator.serviceWorker.ready)
        .then(registration => Promise.all([registration.pushManager.getSubscription(), configLoaded]))
        .then(([subscription, config]) => {
            // An open slot means the collector holds no subscription. Unless this device uploaded
            // just now (the collector closes the slot within one 15-min run), the one it still
            // has was dropped: offer 🔕 so a tap makes a fresh one, never re-upload the dead one.
            if (subscription && Notification.permission === 'granted'
                && (!config.subscriptionUploadUrl || uploadedRecently(subscription.endpoint))) {
                current = subscription;
                remember(true);
                show(true);
            } else if (config.subscriptionUploadUrl) {
                show(false);
            } else if (wasSubscribed()) {
                showLost();
            }
        })
        .catch(err => console.warn('Phone alerts:', err.message || err));
})();

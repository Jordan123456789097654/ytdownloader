// Sign-in and sign-up screen.
(() => {
  const $ = (id) => document.getElementById(id);
  let mode = 'login'; // 'login' | 'signup'
  let signupAllowed = false;

  function setStatus(msg, cls = '') {
    $('status').className = 'status ' + cls;
    $('status').textContent = msg;
  }

  function render() {
    const signup = mode === 'signup';
    $('title').textContent = signup ? 'Create account' : 'Sign in';
    $('subtitle').textContent = signup
      ? 'Choose a username and a password of at least 8 characters.'
      : 'Enter your username and password.';
    $('submit').textContent = signup ? 'Create account' : 'Sign in';
    $('password').autocomplete = signup ? 'new-password' : 'current-password';
    $('password').minLength = signup ? 8 : 0;
    $('switch').hidden = !signupAllowed;
    $('switch-text').textContent = signup ? 'Already have an account?' : 'New here?';
    $('switch-btn').textContent = signup ? 'Sign in' : 'Create an account';
  }

  async function post(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
    return data;
  }

  $('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('submit').disabled = true;
    setStatus('');
    const body = { username: $('username').value.trim(), password: $('password').value };
    try {
      await post(mode === 'signup' ? '/api/auth/signup' : '/api/auth/login', body);
      location.href = '/';
    } catch (err) {
      setStatus(err.message, 'error');
    } finally {
      $('submit').disabled = false;
    }
  });

  $('switch-btn').addEventListener('click', () => {
    mode = mode === 'signup' ? 'login' : 'signup';
    setStatus('');
    render();
  });

  (async () => {
    const res = await fetch('/api/auth/status');
    const status = await res.json();
    if (status.user) return (location.href = '/');
    signupAllowed = status.signupOpen;
    if (!status.hasUsers) {
      if (signupAllowed) mode = 'signup';
      else setStatus('No accounts exist yet. The owner needs to set ADMIN_PASSWORD on the server.', 'error');
    }
    render();
  })();
})();

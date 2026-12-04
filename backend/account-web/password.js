const requestForm = document.querySelector('#request');
const resetForm = document.querySelector('#reset');
const status = document.querySelector('#status');
const errorMessage = document.querySelector('#error');
const explanation = document.querySelector('#description');
const token = location.hash.slice(1);

if (token) {
  // Keep the recovery secret out of server request URLs and browser history.
  history.replaceState(null, '', location.pathname);
  requestForm.hidden = true;
  resetForm.hidden = false;
  document.querySelector('#new-link').hidden = false;
  explanation.textContent = 'Choose a new password for your Campus Pay account.';
}

async function submit(form, path, body, onSuccess) {
  const button = form.querySelector('button');
  if (button.disabled) return;
  button.disabled = true;
  status.textContent = '';
  errorMessage.textContent = '';
  try {
    const response = await fetch('/api/auth/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok || !data.success) throw new Error(data.error || 'Try again in a moment.');
    onSuccess(data);
  } catch (error) {
    errorMessage.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

requestForm.addEventListener('submit', event => {
  event.preventDefault();
  submit(requestForm, 'forgot-password', { email: requestForm.elements.email.value }, data => {
    status.textContent = data.message;
  });
});

resetForm.addEventListener('submit', event => {
  event.preventDefault();
  const newPassword = resetForm.elements.newPassword.value;
  if (newPassword !== resetForm.elements.confirm.value) {
    errorMessage.textContent = 'Your passwords do not match.';
    return;
  }
  submit(resetForm, 'reset-password', { token, newPassword }, () => {
    resetForm.reset();
    resetForm.hidden = true;
    document.querySelector('#new-link').hidden = true;
    explanation.textContent = 'Sign in to Campus Pay with your new password.';
    status.textContent = 'Password updated.';
  });
});

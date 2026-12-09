const accountRoles = ['student', 'vendor'];
const customUsernamePattern = /^[a-z0-9_]{3,24}$/;
const assignedUsernamePattern = /^(student|vendor)_([0-9a-f]{24})$/;
const usernameHelp = 'Use 3 to 24 letters, numbers, or underscores for your username.';
const normalizeUsername = value => typeof value === 'string' ? value.trim().toLowerCase().replace(/^@/, '') : '';

function accountUsername(user) {
  if (!user || !accountRoles.includes(user.role)) return undefined;
  return user.username || `${user.role}_${user._id}`;
}

function usernameLookup(value, role) {
  const username = normalizeUsername(value);
  if (customUsernamePattern.test(username)) return { username };

  const assigned = assignedUsernamePattern.exec(username);
  if (assigned && (!role || assigned[1] === role)) {
    return { _id: assigned[2], role: assigned[1] };
  }
  return null;
}

module.exports = { accountRoles, accountUsername, customUsernamePattern, normalizeUsername, usernameHelp, usernameLookup };

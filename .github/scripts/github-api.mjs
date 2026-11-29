import { execFileSync } from 'node:child_process';
import { CHECK_MARKER } from './parse-issue.mjs';

function runGh(args, { input } = {}) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export function findCheckComment(repo, issueNumber) {
  const raw = runGh([
    'api',
    '--paginate',
    '--slurp',
    `repos/${repo}/issues/${issueNumber}/comments`,
  ]);
  const pages = JSON.parse(raw || '[]');
  const comments = Array.isArray(pages) ? pages.flat() : [];
  for (let i = comments.length - 1; i >= 0; i--) {
    if (typeof comments[i]?.body === 'string' && comments[i].body.includes(CHECK_MARKER)) {
      return comments[i];
    }
  }
  return null;
}

export function upsertCheckComment(repo, issueNumber, body, existingCommentId = null) {
  const payload = JSON.stringify({ body });
  if (existingCommentId) {
    runGh(
      ['api', '-X', 'PATCH', `repos/${repo}/issues/comments/${existingCommentId}`, '--input', '-'],
      { input: payload },
    );
    return;
  }
  runGh(
    ['api', '-X', 'POST', `repos/${repo}/issues/${issueNumber}/comments`, '--input', '-'],
    { input: payload },
  );
}

export function postComment(repo, issueNumber, body) {
  const payload = JSON.stringify({ body });
  runGh(
    ['api', '-X', 'POST', `repos/${repo}/issues/${issueNumber}/comments`, '--input', '-'],
    { input: payload },
  );
}

export function addLabels(repo, issueNumber, labels) {
  if (!labels.length) return;
  const payload = JSON.stringify({ labels });
  runGh(
    ['api', '-X', 'POST', `repos/${repo}/issues/${issueNumber}/labels`, '--input', '-'],
    { input: payload },
  );
}

export function removeLabel(repo, issueNumber, label) {
  try {
    runGh([
      'api',
      '-X',
      'DELETE',
      `repos/${repo}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
    ]);
  } catch (err) {
    const msg = `${err.stderr || ''} ${err.message || ''}`;
    if (msg.includes('404') || msg.includes('Not Found')) return;
    throw err;
  }
}

export function getCollaboratorPermission(repo, login) {
  try {
    const raw = runGh([
      'api',
      `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
    ]);
    const parsed = JSON.parse(raw);
    return parsed?.permission || 'none';
  } catch {
    return 'none';
  }
}

export function closeIssueCompleted(repo, issueNumber) {
  const payload = JSON.stringify({ state: 'closed', state_reason: 'completed' });
  runGh(
    ['api', '-X', 'PATCH', `repos/${repo}/issues/${issueNumber}`, '--input', '-'],
    { input: payload },
  );
}

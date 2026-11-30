export const CLOSED_BODY_NOTE =
  'The runtime rejects an undeclared key with 400 invalid_request, at the top level and inside ' +
  'the filter tree alike: `filters` instead of `filter` is an error rather than a silently ' +
  'unfiltered result, and a leaf carrying `valu` instead of `value` is rejected rather than run ' +
  'with its value dropped.';

export const APPROVAL_REQUEST_MESSAGE_NOTE =
  'When the action needs an approval, execute files an approval request instead of running the ' +
  'action and answers 202; `approvalRequestMessage` becomes the comment of that request. The ' +
  'form route ignores it.';

export const UNTRUSTED_HTML_NOTE = 'sanitize it before rendering (stored/reflected XSS risk)';

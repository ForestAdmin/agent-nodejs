import type { EndUserRefusedError } from '@forestadmin/agent-client';

import { BffHttpError } from '../http/bff-http-error';
import { invalidRequest } from '../http/bff-local-errors';

export default function endUserErrorOf({ reason, message }: EndUserRefusedError): BffHttpError {
  return reason === 'agent-cannot-enforce'
    ? new BffHttpError(403, 'end_user_not_supported', message)
    : invalidRequest(message);
}

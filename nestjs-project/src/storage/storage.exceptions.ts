import { DomainException } from '../common/exceptions/domain.exception';

export class StorageUnavailableException extends DomainException {
  constructor(public readonly operation: string) {
    super('STORAGE_UNAVAILABLE', 502, 'Object storage is unavailable');
  }
}

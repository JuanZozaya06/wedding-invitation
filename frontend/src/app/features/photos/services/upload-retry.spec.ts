import { fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { retryAfter, retryUpload, UploadFailure } from './upload-retry';

describe('upload congestion recovery', () => {
  it('waits for Retry-After and retries a busy server without changing the operation', fakeAsync(() => {
    let calls = 0;
    let result = '';
    retryUpload(async () => {
      if (++calls === 1) throw new UploadFailure('Ocupado', 429, 5000);
      return 'guardado';
    }).then(value => result = value);
    flushMicrotasks();
    tick(4999);
    expect(calls).toBe(1);
    tick(401);
    expect(calls).toBe(2);
    expect(result).toBe('guardado');
  }));

  it('does not retry invalid files, expired credentials or a full album', async () => {
    for (const status of [401, 403, 409, 413, 415, 507]) {
      const operation = jasmine.createSpy().and.rejectWith(new UploadFailure('Error', status));
      await expectAsync(retryUpload(operation)).toBeRejected();
      expect(operation).toHaveBeenCalledTimes(1);
    }
  });

  it('handles gateway errors and interrupted cellular connections', fakeAsync(() => {
    let calls = 0;
    let done = false;
    retryUpload(async () => {
      if (++calls === 1) throw new TypeError('Failed to fetch');
      if (calls === 2) throw new UploadFailure('Gateway', 503);
      return true;
    }).then(() => done = true);
    flushMicrotasks();
    tick(5000);
    expect(calls).toBe(3);
    expect(done).toBeTrue();
  }));

  it('accepts numeric and HTTP-date Retry-After values with bounded waits', () => {
    expect(retryAfter('5')).toBe(5000);
    expect(retryAfter('1000')).toBe(60000);
    expect(retryAfter('invalid')).toBe(0);
    expect(retryAfter(null)).toBe(0);
    expect(retryAfter(new Date(Date.now() + 10000).toUTCString())).toBeGreaterThan(8000);
  });
});

import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { CommercialApiService } from '../../../core/http/commercial-api.service';
import { PhotoApiService } from './photo-api.service';

describe('PhotoApiService', () => {
  let commercial: CommercialApiService;
  let service: PhotoApiService;
  beforeEach(() => {
    TestBed.configureTestingModule({});
    commercial = TestBed.inject(CommercialApiService);
    service = TestBed.inject(PhotoApiService);
  });

  it('resumes server processing after its lease expired during a restart', fakeAsync(() => {
    let checks = 0;
    const requests = spyOn<any>(service, 'uploadRequest').and.callFake(async (path: string) => {
      if (path.endsWith('/upload')) return { state: 'processing', offset: 8 };
      if (path.endsWith('/status')) return { state: ++checks === 1 ? 'receiving' : 'ready', offset: 8 };
      return { state: 'processing', offset: 8 };
    });
    const progress = jasmine.createSpy();
    let finished = false;
    service.upload({ id: 'batch', token: 'limited-bearer' }, 'clip',
      new File(['12345678'], 'clip.mp4'), progress).then(() => finished = true);
    flushMicrotasks();
    tick(4000);
    expect(finished).toBeTrue();
    expect(progress).toHaveBeenCalledWith(100);
    expect(requests.calls.allArgs().map(args => String(args[0]).split('/').pop())).toEqual([
      'upload', 'status', 'complete', 'status',
    ]);
  }));

  it('deletes only through the wedding admin endpoint with explicit confirmation', async () => {
    const request = spyOn(commercial, 'request').and.resolveTo();
    await service.deleteMedia('selected-id');
    expect(request).toHaveBeenCalledOnceWith(
      commercial.adminPath() + '/photos/selected-id', 'DELETE',
      { confirmationId: 'selected-id' }, true,
    );
  });

  it('rechecks the correct endpoint when moving from the gallery to public uploads', async () => {
    const requests = spyOn(commercial, 'request').and.resolveTo({
      uploads_enabled: true,
    });
    await service.initialize(true);
    await service.initialize(false);
    expect(requests.calls.mostRecent().args).toEqual([
      commercial.photoPath() + '/album',
      'GET',
      undefined,
      false,
    ]);
  });

  it('can recover from an initial connection failure on a later visit', async () => {
    const requests = spyOn(commercial, 'request').and.rejectWith(
      new Error('Sin conexión'),
    );
    expect(await service.initialize()).toBeFalse();
    requests.and.resolveTo({ uploads_enabled: true });
    expect(await service.initialize()).toBeTrue();
    expect(requests).toHaveBeenCalledTimes(2);
  });

  it('uses the wedding admin cookie for the gallery and downloads', async () => {
    const requests = spyOn(commercial, 'request').and.resolveTo({
      uploads_enabled: false,
      title: 'Prueba',
    });
    expect(await service.initialize(true)).toBeTrue();
    expect(requests).toHaveBeenCalledWith(
      commercial.adminPath() + '/album',
      'GET',
      undefined,
      true,
    );
    await service.list(null, 'María');
    expect(requests.calls.mostRecent().args[3]).toBeTrue();
    const fetches = spyOn(window, 'fetch').and.resolveTo(
      new Response(new Blob(['photo'])),
    );
    await service.image('photo-id');
    expect(fetches.calls.mostRecent().args[1]?.credentials).toBe('include');
    expect(String(fetches.calls.mostRecent().args[0])).toContain(
      '/admin/weddings/gabriela-y-juan/photos/photo-id/thumbnail',
    );
  });

  it('opens uploads without an invitation and scopes batches to the wedding', async () => {
    const requests = spyOn(commercial, 'request').and.resolveTo({
      uploads_enabled: true,
    });
    expect(await service.initialize()).toBeTrue();
    expect(requests).toHaveBeenCalledWith(
      commercial.photoPath() + '/album',
      'GET',
      undefined,
      false,
    );
    await service.createBatch('María', '¡Felicidades!');
    expect(requests).toHaveBeenCalledWith(
      commercial.photoPath() + '/photo-batches',
      'POST',
      { name: 'María', message: '¡Felicidades!' },
    );
  });

  it('disables uploads when the album is unavailable without consulting the legacy backend', async () => {
    spyOn(commercial, 'request').and.rejectWith(
      new Error('Boda no encontrada.'),
    );
    const fetches = spyOn(window, 'fetch');
    expect(await service.initialize()).toBeFalse();
    expect(fetches).not.toHaveBeenCalled();
  });

  it('uploads with a batch credential and no admin password', async () => {
    const xhr = {
      open: jasmine.createSpy(),
      setRequestHeader: jasmine.createSpy(),
      upload: {},
      status: 200,
      withCredentials: true,
      onload: () => {},
      send: jasmine.createSpy(),
    };
    xhr.send.and.callFake(() => xhr.onload());
    spyOn(window, 'XMLHttpRequest').and.returnValue(
      xhr as unknown as XMLHttpRequest,
    );
    await service.upload(
      { id: 'batch-id', token: 'upload-only' },
      'photo-id',
      new File(['photo'], 'foto.jpg'),
      () => {},
    );
    expect(xhr.open).toHaveBeenCalledWith(
      'POST',
      '/api/public/weddings/gabriela-y-juan/photo-batches/batch-id/photos/photo-id/file',
    );
    expect(xhr.setRequestHeader).toHaveBeenCalledOnceWith(
      'Authorization',
      'Bearer upload-only',
    );
    expect(xhr.withCredentials).toBeFalse();
  });

  it('resumes a video after a lost chunk response and polls storage completion without admin cookies', async () => {
    let offset = 0;
    let lostResponse = true;
    const paths: string[] = [];
    const fetches = spyOn(window, 'fetch').and.callFake(
      async (url, options) => {
        paths.push(String(url));
        expect(options?.credentials).toBe('omit');
        expect(
          (options?.headers as Record<string, string>)['Authorization'],
        ).toBe('Bearer upload-only');
        return new Response(
          JSON.stringify(
            String(url).endsWith('/complete')
              ? { state: 'processing', offset: 8 }
              : String(url).endsWith('/status')
                ? { state: 'ready', offset: 8 }
                : { state: 'receiving', offset, chunkBytes: 4 },
          ),
        );
      },
    );
    const chunks: number[] = [];
    spyOn(window, 'XMLHttpRequest').and.callFake(function () {
      const xhr: any = {
        upload: {},
        open: (_method: string, path: string) =>
          chunks.push(
            Number(new URL(path, location.origin).searchParams.get('offset')),
          ),
        setRequestHeader: () => {},
        status: 200,
      };
      xhr.send = (data: Blob) => {
        expect(xhr.withCredentials).toBeFalse();
        offset += data.size;
        if (lostResponse) {
          lostResponse = false;
          xhr.onerror();
        } else {
          xhr.responseText = JSON.stringify({ state: 'receiving', offset });
          xhr.onload();
        }
      };
      return xhr as XMLHttpRequest;
    });
    const progress = jasmine.createSpy();
    let done = false;
    const pending = service
      .upload(
        { id: 'batch-id', token: 'upload-only' },
        'clip-id',
        new File(['12345678'], 'clip.mp4', { type: 'video/mp4' }),
        progress,
      )
      .then(() => (done = true));
    await pending;
    expect(chunks).toEqual([0, 4]);
    expect(done).toBeTrue();
    expect(progress).toHaveBeenCalledWith(100);
    expect(fetches.calls.count()).toBe(4);
    expect(paths.filter((path) => path.endsWith('/upload')).length).toBe(2);
  });
});

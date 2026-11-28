import { Injectable, inject } from '@angular/core';
import { CommercialApiService } from '../../../core/http/commercial-api.service';
import { isVideo } from '../models/media';
import { UploadFailure, retryAfter, retryUpload } from './upload-retry';

type UploadState = {
  state: 'receiving' | 'processing' | 'ready' | 'error';
  offset: number;
  chunkBytes?: number;
};

export interface AlbumPhoto {
  id: string;
  batchId: string;
  name: string;
  message: string;
  createdAt: string;
  fileName: string;
  mimeType: string;
  size: number;
  deletionPending?: boolean;
}
export interface UploadBatch {
  id: string;
  token: string;
}
type AlbumDetails = {
  uploads_enabled: boolean;
  title: string;
  partnerOne: string;
  partnerTwo: string;
  storage: string;
};

@Injectable({ providedIn: 'root' })
export class PhotoApiService {
  readonly demo = false;
  readonly api = inject(CommercialApiService);

  details?: AlbumDetails;

  get invitationUrl(): string {
    return new URL('.', document.baseURI).href;
  }

  async initialize(admin = false): Promise<boolean> {
    try {
      const details = await this.api.request<AlbumDetails>(
        admin
          ? this.api.adminPath() + '/album'
          : this.api.photoPath() + '/album',
        'GET',
        undefined,
        admin,
      );
      this.details = details;
      return admin || details.uploads_enabled;
    } catch {
      this.details = undefined;
      return false;
    }
  }

  createBatch(name: string, message: string): Promise<UploadBatch> {
    return this.api.request(this.api.photoPath() + '/photo-batches', 'POST', {
      name,
      message,
    });
  }

  upload(
    batch: UploadBatch,
    id: string,
    file: File,
    progress: (value: number) => void,
  ): Promise<void> {
    if (isVideo(file)) return this.uploadVideo(batch, id, file, progress);
    return retryUpload(() => new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const path = `/public/weddings/${encodeURIComponent(this.api.weddingCode)}/photo-batches/${encodeURIComponent(batch.id)}/photos/${encodeURIComponent(id)}/file`;
      xhr.open('POST', this.api.endpoint(path));
      xhr.withCredentials = false;
      xhr.setRequestHeader('Authorization', `Bearer ${batch.token}`);
      xhr.timeout = 300000;
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable)
          progress(Math.min(90, Math.round((event.loaded / event.total) * 90)));
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve();
          return;
        }
        let message = 'No pudimos subir este archivo. Puedes reintentar.';
        try {
          const result = JSON.parse(xhr.responseText);
          if (typeof result.detail === 'string') message = result.detail;
        } catch {
          /* generic message */
        }
        reject(new UploadFailure(message, xhr.status, retryAfter(xhr.getResponseHeader('Retry-After'))));
      };
      xhr.onerror = xhr.ontimeout = () =>
        reject(
          new UploadFailure(
            'La conexión se interrumpió. Reintenta los archivos pendientes.',
          ),
        );
      const form = new FormData();
      form.append('file', file);
      xhr.send(form);
    }));
  }

  originalUrl(id: string, playback = false): string {
    return this.api.endpoint(
      `${this.api.adminPath()}/photos/${encodeURIComponent(id)}/${playback ? 'playback' : 'original'}`,
      true,
    );
  }

  async discardUploads(batch: UploadBatch, ids: string[]): Promise<void> {
    await Promise.allSettled(
      ids.map((id) =>
        fetch(
          this.api.endpoint(
            `/public/weddings/${encodeURIComponent(this.api.weddingCode)}/photo-batches/${encodeURIComponent(batch.id)}/photos/${encodeURIComponent(id)}/cancel`,
          ),
          {
            method: 'POST',
            credentials: 'omit',
            keepalive: true,
            headers: { Authorization: `Bearer ${batch.token}` },
          },
        ),
      ),
    );
  }

  private async uploadVideo(
    batch: UploadBatch,
    id: string,
    file: File,
    progress: (value: number) => void,
  ): Promise<void> {
    const base = `/public/weddings/${encodeURIComponent(this.api.weddingCode)}/photo-batches/${encodeURIComponent(batch.id)}/photos/${encodeURIComponent(id)}`;
    const initialize = () => retryUpload(() =>
      this.uploadRequest(base + '/upload', batch, 'POST', {
        file_name: file.name,
        size: file.size,
      }));
    let current = await initialize();
    let retries = 0;
    while (
      current.state !== 'ready' &&
      current.state !== 'processing' &&
      current.offset < file.size
    ) {
      const offset = current.offset;
      const end = Math.min(
        offset +
          Math.min(current.chunkBytes || 8 * 1024 * 1024, 8 * 1024 * 1024),
        file.size,
      );
      try {
        current = await this.uploadChunk(
          base + `/chunks?offset=${offset}`,
          batch,
          file.slice(offset, end),
          (loaded) =>
            progress(
              Math.min(90, Math.round(((offset + loaded) / file.size) * 90)),
            ),
        );
        if (current.offset <= offset)
          throw new Error(
            'No pudimos avanzar la subida. Reintenta el archivo.',
          );
        retries = 0;
        progress(Math.min(90, Math.round((current.offset / file.size) * 90)));
      } catch (error) {
        if (++retries > 4 || (error instanceof UploadFailure && !error.retryable)) throw error;
        if (error instanceof UploadFailure && error.status !== 0)
          await new Promise(resolve => setTimeout(resolve, Math.max(error.retryAfterMs, 1000 * 2 ** retries)));
        current = await initialize();
      }
    }
    if (current.state === 'ready') {
      progress(100);
      return;
    }
    const deadline = Date.now() + 60 * 60 * 1000;
    let recoveries = 0;
    while (current.state !== 'ready' && Date.now() < deadline) {
      // A stale processing lease after an API restart becomes receiving; complete
      // revalidates the saved file and safely reuses the same storage keys.
      if (current.state !== 'processing') {
        if (++recoveries > 5) break;
        current = await retryUpload(() => this.uploadRequest(base + '/complete', batch, 'POST'));
        if (current.state === 'ready') break;
      }
      progress(95);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      current = await retryUpload(() => this.uploadRequest(base + '/status', batch));
    }
    if (current.state !== 'ready')
      throw new Error(
        'No pudimos terminar de guardar este video. Reintenta: conservamos las partes recibidas.',
      );
    progress(100);
  }

  private async uploadRequest(
    path: string,
    batch: UploadBatch,
    method = 'GET',
    body?: object,
  ): Promise<UploadState> {
    const response = await fetch(this.api.endpoint(path), {
      method,
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(60000),
      headers: {
        Authorization: `Bearer ${batch.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new UploadFailure(
        typeof data.detail === 'string'
          ? data.detail
          : 'No pudimos subir el video. Intenta nuevamente.', response.status,
        retryAfter(response.headers.get('Retry-After')),
      );
    return data;
  }

  private uploadChunk(
    path: string,
    batch: UploadBatch,
    chunk: Blob,
    progress: (loaded: number) => void,
  ): Promise<UploadState> {
    return new Promise<UploadState>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', this.api.endpoint(path));
      xhr.withCredentials = false;
      xhr.timeout = 240000;
      xhr.setRequestHeader('Authorization', `Bearer ${batch.token}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) progress(event.loaded);
      };
      xhr.onload = () => {
        try {
          const result = JSON.parse(xhr.responseText);
          if (xhr.status >= 200 && xhr.status < 300) resolve(result);
          else
            reject(
              new UploadFailure(
                typeof result.detail === 'string'
                  ? result.detail
                  : 'No pudimos enviar esta parte del video.', xhr.status,
                retryAfter(xhr.getResponseHeader('Retry-After')),
              ),
            );
        } catch {
          reject(new UploadFailure('No pudimos enviar esta parte del video.', xhr.status));
        }
      };
      xhr.onerror = xhr.ontimeout = () =>
        reject(
          new UploadFailure(
            'Se interrumpió la conexión. Puedes reintentar desde la última parte recibida.',
          ),
        );
      xhr.send(chunk);
    });
  }

  list(
    cursor: string | null,
    search: string,
  ): Promise<{ photos: AlbumPhoto[]; nextCursor: string | null }> {
    const query = new URLSearchParams({ search });
    if (cursor) query.set('cursor', cursor);
    return this.api.request(
      `${this.api.adminPath()}/photos?${query}`,
      'GET',
      undefined,
      true,
    );
  }

  async image(id: string, original = false): Promise<Blob> {
    const response = await fetch(
      this.api.endpoint(
        `${this.api.adminPath()}/photos/${encodeURIComponent(id)}/${original ? 'original' : 'thumbnail'}`,
        true,
      ),
      {
        credentials: 'include',
        cache: 'no-store',
        signal: AbortSignal.timeout(60000),
      },
    );
    if (response.status === 401) this.api.sessionExpired.next();
    if (!response.ok)
      throw new Error(
        response.status === 401
          ? 'La sesión venció. Vuelve a entrar al panel.'
          : 'No pudimos descargar el archivo. Intenta otra vez.',
      );
    return response.blob();
  }

  async deleteMedia(id: string): Promise<void> {
    await this.api.request(
      `${this.api.adminPath()}/photos/${encodeURIComponent(id)}`,
      'DELETE',
      { confirmationId: id },
      true,
    );
  }
}

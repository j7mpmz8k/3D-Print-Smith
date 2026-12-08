import { requestJson } from './httpClient';

type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

interface ImageListResponse {
  images: ImageMeta[];
}

interface ImageResponse {
  image: ImageMeta;
}

interface DeleteImageResponse {
  ok: boolean;
}

export interface ImageMeta {
  imageId: number;
  projectId: number;
  derivedFromImageId: number | null;
  originalFilename: string;
  mimeType: ImageMimeType;
  width: number;
  height: number;
  url: string;
  createdAt: string;
}

export const imagesApi = {
  async list(projectId: number): Promise<ImageMeta[]> {
    const response = await requestJson<ImageListResponse>(`/api/projects/${projectId}/images`, {});
    return response.images;
  },

  async upload(
    projectId: number,
    file: Blob,
    filename: string,
    derivedFromImageId: number | null,
  ): Promise<ImageMeta> {
    // requestJson only sets Content-Type for string bodies, so the browser is
    // free to add the multipart boundary header that FormData requires.
    const formData = new FormData();
    formData.append('file', file, filename.trim());
    if (derivedFromImageId !== null) {
      formData.append('derivedFromImageId', String(derivedFromImageId));
    }

    const response = await requestJson<ImageResponse>(`/api/projects/${projectId}/images`, {
      method: 'POST',
      body: formData,
    });
    return response.image;
  },

  async deleteImage(imageId: number): Promise<void> {
    await requestJson<DeleteImageResponse>(`/api/images/${imageId}`, { method: 'DELETE' });
  },
};

export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

export interface StoredImageAttachment {
  placeholder: string;
  tempPath: string;
  fileName: string;
}

export interface ManagerImageAttachmentReference extends ImageAttachmentReference {
  id: string;
}

export interface ImageAttachmentReference {
  placeholder: string;
  path: string;
}

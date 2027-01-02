import { z } from 'zod/v4';

export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

export const ImageAttachmentPlaceholderSchema = z.string().regex(/^\[Image #[1-9]\d*\]$/u);
export const ProposalImagesSchema = z.array(ImageAttachmentPlaceholderSchema).nonempty();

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

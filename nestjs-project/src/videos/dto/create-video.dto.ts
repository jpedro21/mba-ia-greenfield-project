import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import {
  MAX_MIME_TYPE_LENGTH,
  MAX_ORIGINAL_FILENAME_LENGTH,
} from '../videos.constants';

export class CreateVideoDto {
  /** Original name of the file being uploaded; its extension is preserved in the storage key. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ORIGINAL_FILENAME_LENGTH)
  original_filename: string;

  /**
   * Declared size of the file in bytes. The 10 GB ceiling is enforced by the
   * service so an over-limit value maps to FILE_SIZE_EXCEEDS_LIMIT rather than
   * to a generic validation error (Error Catalog).
   */
  @IsInt()
  @Min(1)
  size_bytes: number;

  /** Optional client-reported MIME type, used as the multipart content type. */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_MIME_TYPE_LENGTH)
  mime_type?: string;
}

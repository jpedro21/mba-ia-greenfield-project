import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { MAX_PART_NUMBER, MIN_PART_NUMBER } from '../videos.constants';

export class CompleteUploadPartDto {
  /** 1-based part number, matching the S3 PartNumber. */
  @IsInt()
  @Min(MIN_PART_NUMBER)
  @Max(MAX_PART_NUMBER)
  part_number: number;

  /** ETag returned by storage when that part was uploaded. */
  @IsString()
  @IsNotEmpty()
  etag: string;
}

export class CompleteUploadDto {
  /** The client's part ledger, as collected from each part upload's ETag. */
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => CompleteUploadPartDto)
  parts: CompleteUploadPartDto[];
}

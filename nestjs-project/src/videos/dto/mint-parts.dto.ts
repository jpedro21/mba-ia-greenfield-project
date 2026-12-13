import { ArrayNotEmpty, IsArray, IsInt, Max, Min } from 'class-validator';
import { MAX_PART_NUMBER, MIN_PART_NUMBER } from '../videos.constants';

export class MintPartsDto {
  /** 1-based part numbers the client wants presigned upload URLs for. */
  @IsArray()
  @ArrayNotEmpty()
  @IsInt({ each: true })
  @Min(MIN_PART_NUMBER, { each: true })
  @Max(MAX_PART_NUMBER, { each: true })
  part_numbers: number[];
}

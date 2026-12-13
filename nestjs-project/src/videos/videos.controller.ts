import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/auth.types';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { MintPartsDto } from './dto/mint-parts.dto';
import { PlaybackUrlQueryDto } from './dto/playback-url-query.dto';
import { VideosService } from './videos.service';
import type {
  CompleteUploadResponse,
  CreateDraftUploadResponse,
  MintedPartUrlsResponse,
  PlaybackUrlResponse,
  UploadSessionResponse,
  VideoStatusResponse,
} from './videos.types';

const errorEnvelopeSchema = { $ref: getSchemaPath(ApiErrorEnvelope) };

const UNAUTHORIZED_RESPONSE = {
  status: 401,
  description: 'Missing or invalid access token',
  schema: errorEnvelopeSchema,
};

const NOT_OWNER_RESPONSE = {
  status: 403,
  description: 'Video belongs to another channel',
  schema: errorEnvelopeSchema,
};

const NOT_FOUND_RESPONSE = {
  status: 404,
  description: 'No video matches the given public identifier',
  schema: errorEnvelopeSchema,
};

const VALIDATION_RESPONSE = {
  status: 400,
  description: 'Validation failed',
  schema: errorEnvelopeSchema,
};

@ApiTags('videos')
@ApiBearerAuth('access-token')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @ApiOperation({
    summary: 'Pre-register a video upload',
    description:
      'Creates the video as a draft and opens a multipart upload in object storage, returning the upload session the client sends its parts against.',
  })
  @ApiResponse({
    status: 201,
    description: 'Draft video created and multipart upload opened',
    schema: {
      properties: {
        public_id: { type: 'string' },
        status: { type: 'string', example: 'draft' },
        upload_id: { type: 'string' },
        part_size: { type: 'integer', example: 67108864 },
        expires_at: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed or the declared size exceeds the 10 GB limit',
    schema: errorEnvelopeSchema,
  })
  @ApiResponse(UNAUTHORIZED_RESPONSE)
  @ApiResponse({
    status: 502,
    description: 'Object storage is unavailable',
    schema: errorEnvelopeSchema,
  })
  async create(
    @Body() dto: CreateVideoDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<CreateDraftUploadResponse> {
    return this.videosService.createDraftUpload(dto, user.sub);
  }

  @Get(':publicId')
  @ApiOperation({
    summary: 'Read a video status and metadata',
    description:
      "Returns the video's lifecycle status, processing metadata, and timestamps to its owner.",
  })
  @ApiResponse({
    status: 200,
    description: 'Video state returned',
    schema: {
      properties: {
        public_id: { type: 'string' },
        status: {
          type: 'string',
          enum: ['draft', 'processing', 'ready', 'failed'],
        },
        original_filename: { type: 'string' },
        size_bytes: { type: 'integer', nullable: true },
        duration_seconds: { type: 'number', nullable: true },
        width: { type: 'integer', nullable: true },
        height: { type: 'integer', nullable: true },
        video_codec: { type: 'string', nullable: true },
        audio_codec: { type: 'string', nullable: true },
        failure_reason: { type: 'string', nullable: true },
        processed_at: { type: 'string', format: 'date-time', nullable: true },
        created_at: { type: 'string', format: 'date-time' },
        updated_at: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse(UNAUTHORIZED_RESPONSE)
  @ApiResponse(NOT_OWNER_RESPONSE)
  @ApiResponse(NOT_FOUND_RESPONSE)
  async findOne(
    @Param('publicId') publicId: string,
    @CurrentUser() user: JwtPayload,
  ): Promise<VideoStatusResponse> {
    return this.videosService.findByPublicId(publicId, user.sub);
  }

  @Get(':publicId/upload-session')
  @ApiOperation({
    summary: 'Read the upload session for resumption',
    description:
      'Returns the session state and the parts object storage already holds, so an interrupted large upload can resume without re-sending them.',
  })
  @ApiResponse({
    status: 200,
    description: 'Upload session state returned',
    schema: {
      properties: {
        status: {
          type: 'string',
          enum: ['uploading', 'completed', 'aborted', 'expired'],
        },
        part_size: { type: 'integer' },
        expires_at: { type: 'string', format: 'date-time' },
        parts: {
          type: 'array',
          items: {
            properties: {
              part_number: { type: 'integer' },
              status: { type: 'string', enum: ['pending', 'uploaded'] },
              size_bytes: { type: 'integer', nullable: true },
            },
          },
        },
      },
    },
  })
  @ApiResponse(UNAUTHORIZED_RESPONSE)
  @ApiResponse(NOT_OWNER_RESPONSE)
  @ApiResponse(NOT_FOUND_RESPONSE)
  async uploadSession(
    @Param('publicId') publicId: string,
    @CurrentUser() user: JwtPayload,
  ): Promise<UploadSessionResponse> {
    return this.videosService.getUploadSession(publicId, user.sub);
  }

  @Post(':publicId/upload-parts')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Mint presigned part upload URLs',
    description:
      'Returns one presigned URL per requested part number; the client PUTs bytes straight to object storage, so no video data passes through the API.',
  })
  @ApiResponse({
    status: 200,
    description: 'Presigned part URLs returned',
    schema: {
      properties: {
        parts: {
          type: 'array',
          items: {
            properties: {
              part_number: { type: 'integer' },
              url: { type: 'string' },
              expires_at: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
    },
  })
  @ApiResponse(VALIDATION_RESPONSE)
  @ApiResponse(UNAUTHORIZED_RESPONSE)
  @ApiResponse(NOT_OWNER_RESPONSE)
  @ApiResponse(NOT_FOUND_RESPONSE)
  @ApiResponse({
    status: 409,
    description: 'Upload session is no longer active',
    schema: errorEnvelopeSchema,
  })
  @ApiResponse({
    status: 502,
    description: 'Object storage is unavailable',
    schema: errorEnvelopeSchema,
  })
  async mintParts(
    @Param('publicId') publicId: string,
    @Body() dto: MintPartsDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<MintedPartUrlsResponse> {
    return this.videosService.mintPartUrls(
      publicId,
      dto.part_numbers,
      user.sub,
    );
  }

  @Post(':publicId/upload-complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Complete the upload and start processing',
    description:
      'Verifies the reported part ledger against object storage, finalizes the multipart upload, advances the video to processing, and publishes the processing job.',
  })
  @ApiResponse({
    status: 200,
    description: 'Upload completed and processing enqueued',
    schema: {
      properties: {
        public_id: { type: 'string' },
        status: { type: 'string', example: 'processing' },
      },
    },
  })
  @ApiResponse(VALIDATION_RESPONSE)
  @ApiResponse(UNAUTHORIZED_RESPONSE)
  @ApiResponse(NOT_OWNER_RESPONSE)
  @ApiResponse(NOT_FOUND_RESPONSE)
  @ApiResponse({
    status: 409,
    description:
      'Upload already completed, session inactive, or the reported parts disagree with storage',
    schema: errorEnvelopeSchema,
  })
  @ApiResponse({
    status: 502,
    description: 'Object storage is unavailable',
    schema: errorEnvelopeSchema,
  })
  async completeUpload(
    @Param('publicId') publicId: string,
    @Body() dto: CompleteUploadDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<CompleteUploadResponse> {
    return this.videosService.completeUpload(publicId, dto.parts, user.sub);
  }

  @Get(':publicId/playback-url')
  @ApiOperation({
    summary: 'Mint a presigned playback or download URL',
    description:
      'Returns a short-lived presigned URL that serves byte-range streaming and, with disposition=attachment, a file download. The URL is minted per request and must not be stored by the client.',
  })
  @ApiResponse({
    status: 200,
    description: 'Presigned playback URL returned',
    schema: {
      properties: {
        url: { type: 'string' },
        expires_at: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse(VALIDATION_RESPONSE)
  @ApiResponse(UNAUTHORIZED_RESPONSE)
  @ApiResponse(NOT_OWNER_RESPONSE)
  @ApiResponse(NOT_FOUND_RESPONSE)
  @ApiResponse({
    status: 409,
    description: 'Video is still processing, or its processing failed',
    schema: errorEnvelopeSchema,
  })
  @ApiResponse({
    status: 502,
    description: 'The source object is absent from object storage',
    schema: errorEnvelopeSchema,
  })
  async playbackUrl(
    @Param('publicId') publicId: string,
    @Query() query: PlaybackUrlQueryDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<PlaybackUrlResponse> {
    return this.videosService.mintPlaybackUrl(
      publicId,
      query.disposition,
      user.sub,
    );
  }
}

import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  OneToMany,
  OneToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { bigintNumberTransformer } from './numeric.transformer';
import { UploadPart } from './upload-part.entity';
import { Video } from './video.entity';

export enum UploadSessionStatus {
  Uploading = 'uploading',
  Completed = 'completed',
  Aborted = 'aborted',
  Expired = 'expired',
}

@Entity('upload_sessions')
@Index('IDX_upload_sessions_video_id', ['video_id'], { unique: true })
@Index('IDX_upload_sessions_status_expires_at', ['status', 'expires_at'])
export class UploadSession {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Owning side of the one-to-one with Video (TD-05). */
  @Column({ type: 'uuid' })
  video_id: string;

  /** S3 multipart `UploadId` returned by `CreateMultipartUpload` (TD-04). */
  @Column({ type: 'varchar', length: 512 })
  upload_id: string;

  /** Target source key of the multipart upload. */
  @Column({ type: 'varchar', length: 512 })
  object_key: string;

  /** Part size the client must use for every part except the last (TD-04). */
  @Column({ type: 'bigint', transformer: bigintNumberTransformer })
  part_size: number;

  @Column({
    type: 'enum',
    enum: UploadSessionStatus,
    enumName: 'upload_sessions_status_enum',
    default: UploadSessionStatus.Uploading,
  })
  status: UploadSessionStatus;

  /** Deadline the stale-upload sweep uses to reconcile abandoned uploads (TD-13). */
  @Column({ type: 'timestamp' })
  expires_at: Date;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;

  @OneToOne(() => Video, (video) => video.upload_session)
  @JoinColumn({ name: 'video_id' })
  video: Video;

  @OneToMany(() => UploadPart, (part) => part.upload_session)
  parts: UploadPart[];
}

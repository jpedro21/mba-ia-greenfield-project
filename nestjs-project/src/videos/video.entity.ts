import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  bigintNumberTransformer,
  numericNumberTransformer,
} from './numeric.transformer';
import { UploadSession } from './upload-session.entity';

/** The video lifecycle reflected in the database (TD-12). */
export enum VideoStatus {
  Draft = 'draft',
  Processing = 'processing',
  Ready = 'ready',
  Failed = 'failed',
}

@Entity('videos')
@Index('IDX_videos_public_id', ['public_id'], { unique: true })
@Index('IDX_videos_channel_id', ['channel_id'])
@Index('IDX_videos_status_created_at', ['status', 'created_at'])
export class Video {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Externally visible identifier — see `public-id.util.ts` (TD-11). */
  @Column({ type: 'varchar', length: 64 })
  public_id: string;

  @Column({ type: 'uuid' })
  channel_id: string;

  /** Captured when the upload starts; its extension is preserved in the key. */
  @Column({ type: 'varchar', length: 255 })
  original_filename: string;

  /** Storage key of the source object (TD-02). */
  @Column({ type: 'varchar', length: 512 })
  source_key: string;

  /** Written by the processor (TD-08). */
  @Column({ type: 'varchar', length: 512, nullable: true })
  thumbnail_key: string | null;

  @Column({
    type: 'enum',
    enum: VideoStatus,
    enumName: 'videos_status_enum',
    default: VideoStatus.Draft,
  })
  status: VideoStatus;

  /** Declared at creation, reconciled against storage at completion (TD-06). */
  @Column({
    type: 'bigint',
    nullable: true,
    transformer: bigintNumberTransformer,
  })
  size_bytes: number | null;

  @Column({
    type: 'numeric',
    nullable: true,
    transformer: numericNumberTransformer,
  })
  duration_seconds: number | null;

  @Column({ type: 'integer', nullable: true })
  width: number | null;

  @Column({ type: 'integer', nullable: true })
  height: number | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  video_codec: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  audio_codec: string | null;

  /** Set on the `failed` transition (TD-12). */
  @Column({ type: 'varchar', length: 1024, nullable: true })
  failure_reason: string | null;

  /** Set when `status` reaches `ready` (TD-12). */
  @Column({ type: 'timestamp', nullable: true })
  processed_at: Date | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;

  @ManyToOne(() => Channel)
  @JoinColumn({ name: 'channel_id' })
  channel: Channel;

  /** Inverse side of the one-to-one owned by UploadSession (TD-05). */
  @OneToOne(() => UploadSession, (session) => session.video)
  upload_session?: UploadSession;
}

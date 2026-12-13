import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { bigintNumberTransformer } from './numeric.transformer';
import { UploadSession } from './upload-session.entity';

export enum UploadPartStatus {
  Pending = 'pending',
  Uploaded = 'uploaded',
}

@Entity('upload_parts')
@Index(
  'IDX_upload_parts_session_part_number',
  ['upload_session_id', 'part_number'],
  {
    unique: true,
  },
)
export class UploadPart {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  upload_session_id: string;

  /** 1-based; matches the S3 `PartNumber` (TD-05). */
  @Column({ type: 'integer' })
  part_number: number;

  @Column({
    type: 'enum',
    enum: UploadPartStatus,
    enumName: 'upload_parts_status_enum',
    default: UploadPartStatus.Pending,
  })
  status: UploadPartStatus;

  /** Recorded from storage `ListParts` at completion, then reused in `CompleteMultipartUpload` (TD-06). */
  @Column({ type: 'varchar', length: 100, nullable: true })
  etag: string | null;

  /** Recorded from storage `ListParts` at completion (TD-06). */
  @Column({
    type: 'bigint',
    nullable: true,
    transformer: bigintNumberTransformer,
  })
  size_bytes: number | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;

  @ManyToOne(() => UploadSession, (session) => session.parts)
  @JoinColumn({ name: 'upload_session_id' })
  upload_session: UploadSession;
}

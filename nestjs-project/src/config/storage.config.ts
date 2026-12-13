import { registerAs } from '@nestjs/config';
import {
  S3_BUCKET_DEFAULT,
  S3_CREDENTIAL_DEFAULTS,
  S3_ENDPOINT_DEFAULTS,
  S3_REGION_DEFAULT,
} from '../storage/storage.constants';

export default registerAs('storage', () => ({
  endpointInternal:
    process.env.S3_ENDPOINT_INTERNAL ?? S3_ENDPOINT_DEFAULTS.INTERNAL,
  endpointPublic: process.env.S3_ENDPOINT_PUBLIC ?? S3_ENDPOINT_DEFAULTS.PUBLIC,
  accessKey: process.env.S3_ACCESS_KEY ?? S3_CREDENTIAL_DEFAULTS.ACCESS_KEY,
  secretKey: process.env.S3_SECRET_KEY ?? S3_CREDENTIAL_DEFAULTS.SECRET_KEY,
  bucket: process.env.S3_BUCKET ?? S3_BUCKET_DEFAULT,
  region: process.env.S3_REGION ?? S3_REGION_DEFAULT,
  forcePathStyle: (process.env.S3_FORCE_PATH_STYLE ?? 'true') === 'true',
}));

"""FrameDrop's own storage on Cloudflare R2 (S3-compatible).

The browser uploads straight to R2 with short-lived signed URLs, so videos never pass through the
server. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY (and optionally R2_BUCKET).
"""
from __future__ import annotations

import os
import threading

BUCKET = os.environ.get("R2_BUCKET", "framedrop-videos")
_client = None
_lock = threading.Lock()
_ready = False
_problem = ""


def configured() -> bool:
    return all(os.environ.get(k) for k in ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"))


def client():
    global _client
    if _client is None:
        import boto3
        from botocore.config import Config
        _client = boto3.client(
            "s3",
            endpoint_url=f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com",
            aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
            aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"],
            region_name="auto",
            config=Config(signature_version="s3v4", retries={"max_attempts": 5, "mode": "standard"}),
        )
    return _client


def ensure_ready(origins: list[str]) -> str:
    """Create the bucket and allow the browser to upload to it. Returns '' when ready, else the problem."""
    global _ready, _problem
    if _ready:
        return ""
    with _lock:
        if _ready:
            return ""
        c = client()
        try:
            try:
                c.head_bucket(Bucket=BUCKET)
            except Exception:
                c.create_bucket(Bucket=BUCKET)
            c.put_bucket_cors(Bucket=BUCKET, CORSConfiguration={"CORSRules": [{
                "AllowedOrigins": origins, "AllowedMethods": ["PUT", "GET", "HEAD"],
                "AllowedHeaders": ["*"], "ExposeHeaders": ["ETag"], "MaxAgeSeconds": 86400}]})
            _ready, _problem = True, ""
        except Exception as e:  # e.g. a token without admin rights
            _problem = f"FrameDrop storage is not ready: {e}"
        return _problem


def start(key: str) -> str:
    return client().create_multipart_upload(Bucket=BUCKET, Key=key, ContentType="video/mp4")["UploadId"]


def part_url(key: str, upload_id: str, n: int) -> str:
    return client().generate_presigned_url("upload_part", ExpiresIn=3600, Params={
        "Bucket": BUCKET, "Key": key, "UploadId": upload_id, "PartNumber": n})


def complete(key: str, upload_id: str, parts: list[dict]) -> int:
    c = client()
    c.complete_multipart_upload(Bucket=BUCKET, Key=key, UploadId=upload_id, MultipartUpload={
        "Parts": [{"PartNumber": int(p["n"]), "ETag": str(p["etag"])} for p in parts]})
    return int(c.head_object(Bucket=BUCKET, Key=key)["ContentLength"])


def abort(key: str, upload_id: str) -> None:
    try:
        client().abort_multipart_upload(Bucket=BUCKET, Key=key, UploadId=upload_id)
    except Exception:
        pass


def get_url(key: str, filename: str, download: bool) -> str:
    disp = f'{"attachment" if download else "inline"}; filename="{filename}"'
    return client().generate_presigned_url("get_object", ExpiresIn=6 * 3600, Params={
        "Bucket": BUCKET, "Key": key, "ResponseContentDisposition": disp, "ResponseContentType": "video/mp4"})


def delete(key: str) -> None:
    client().delete_object(Bucket=BUCKET, Key=key)

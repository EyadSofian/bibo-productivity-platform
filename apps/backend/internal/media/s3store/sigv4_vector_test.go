package s3store

import (
	"context"
	"net/url"
	"testing"
	"time"
)

// AWS's published query-string SigV4 example ("Authenticating Requests: Using
// Query Parameters"). If this passes, the signer is correct and a
// SignatureDoesNotMatch in production points at credentials/region/endpoint.
func TestPresignMatchesAWSReferenceVector(t *testing.T) {
	s := &Store{
		cfg: Config{Endpoint: "https://s3.amazonaws.com", Bucket: "examplebucket", Region: "us-east-1",
			AccessKey: "AKIAIOSFODNN7EXAMPLE", SecretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"},
		now: func() time.Time { return time.Date(2013, 5, 24, 0, 0, 0, 0, time.UTC) },
	}
	raw, _, err := s.presignUnchecked("GET", "test.txt", 86400*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(raw)
	const want = "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
	if got := u.Query().Get("X-Amz-Signature"); got != want {
		t.Fatalf("signature %s, want %s", got, want)
	}
}

// AWS's published Authorization-header example (GET Object with Range).
func TestHeaderSigningMatchesAWSReferenceVector(t *testing.T) {
	s := &Store{
		cfg: Config{Endpoint: "https://s3.amazonaws.com", Bucket: "examplebucket", Region: "us-east-1",
			AccessKey: "AKIAIOSFODNN7EXAMPLE", SecretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"},
		now: func() time.Time { return time.Date(2013, 5, 24, 0, 0, 0, 0, time.UTC) },
	}
	req, err := s.signedRequest(context.Background(), "GET", "test.txt", map[string]string{"Range": "bytes=0-9"})
	if err != nil {
		t.Fatal(err)
	}
	const want = "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
		"SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
		"Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
	if got := req.Header.Get("Authorization"); got != want {
		t.Fatalf("authorization\n got %s\nwant %s", got, want)
	}
	if req.URL.Host != "examplebucket.s3.amazonaws.com" || req.Header.Get("x-amz-date") != "20130524T000000Z" {
		t.Fatalf("request = %s %v", req.URL, req.Header)
	}
}

// Command front is a prototype native front process for @ngrok/app-server.
// It serves the client build from memory (with the build's precompressed
// copies), and pipes every other request to the Node server, compressing
// text responses and flushing after each upstream chunk so a streamed page
// shell reaches the client at once.
package main

import (
	"flag"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/andybalholm/brotli"
	"github.com/klauspost/compress/gzip"
)

type file struct {
	typ           string
	raw, br, gzip []byte
	etag          string
}

var securityHeaders = [][2]string{
	{"X-Content-Type-Options", "nosniff"},
	{"Referrer-Policy", "strict-origin-when-cross-origin"},
	{"Cross-Origin-Opener-Policy", "same-origin"},
}

func loadStatic(root string) map[string]*file {
	files := map[string]*file{}
	_ = filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || strings.HasPrefix(d.Name(), ".") {
			return nil
		}
		raw, _ := os.ReadFile(path)
		dir, name := filepath.Split(path)
		br, _ := os.ReadFile(filepath.Join(dir, "."+name+".br"))
		gz, _ := os.ReadFile(filepath.Join(dir, "."+name+".gz"))
		typ := mime.TypeByExtension(filepath.Ext(name))
		if typ == "" {
			typ = "application/octet-stream"
		}
		rel, _ := filepath.Rel(root, path)
		files["/"+filepath.ToSlash(rel)] = &file{typ: typ, raw: raw, br: br, gzip: gz, etag: `"` + strconv.Itoa(len(raw)) + "-" + strconv.FormatUint(uint64(fnv(raw)), 36) + `"`}
		return nil
	})
	return files
}

func fnv(b []byte) uint32 {
	h := uint32(2166136261)
	for _, c := range b {
		h = (h ^ uint32(c)) * 16777619
	}
	return h
}

// encoding picks br or gzip from Accept-Encoding. Prototype: ignores q-values
// other than q=0, which is enough for browsers and oha.
func encoding(accept string) string {
	br, gz := false, false
	for _, part := range strings.Split(accept, ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if strings.Contains(params, "q=0") && !strings.Contains(params, "q=0.") {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(name)) {
		case "br":
			br = true
		case "gzip":
			gz = true
		}
	}
	if br {
		return "br"
	}
	if gz {
		return "gzip"
	}
	return ""
}

func compressible(typ string) bool {
	return strings.HasPrefix(typ, "text/") || strings.Contains(typ, "json") || strings.Contains(typ, "javascript") || strings.Contains(typ, "+xml") || strings.HasPrefix(typ, "text/x-component")
}

var hopHeaders = map[string]bool{"Connection": true, "Keep-Alive": true, "Transfer-Encoding": true, "Upgrade": true, "Proxy-Connection": true, "Te": true, "Trailer": true}

type flushWriter interface {
	io.Writer
	Flush() error
}

var gzipPool = sync.Pool{New: func() any { w, _ := gzip.NewWriterLevel(io.Discard, 4); return w }}
var brPool = sync.Pool{New: func() any { return brotli.NewWriterOptions(io.Discard, brotli.WriterOptions{Quality: 4, LGWin: 18}) }}

func main() {
	listen := flag.String("listen", ":4200", "address to listen on")
	upstream := flag.String("upstream", "127.0.0.1:4100", "Node app-server address (host:port or unix socket path)")
	client := flag.String("client", "build/client", "client build directory")
	compress := flag.Bool("compress", true, "compress proxied text responses")
	flag.Parse()

	files := loadStatic(*client)
	dial := func(network, addr string) (net.Conn, error) { return net.Dial("tcp", *upstream) }
	if strings.HasPrefix(*upstream, "/") {
		dial = func(network, addr string) (net.Conn, error) { return net.Dial("unix", *upstream) }
	}
	transport := &http.Transport{
		Dial:                dial,
		MaxIdleConns:        4096,
		MaxIdleConnsPerHost: 4096,
		IdleConnTimeout:     90 * time.Second,
		DisableCompression:  true,
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if f, ok := files[r.URL.Path]; ok && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
			h := w.Header()
			for _, kv := range securityHeaders {
				h.Set(kv[0], kv[1])
			}
			h.Set("Content-Type", f.typ)
			h.Set("ETag", f.etag)
			if strings.HasPrefix(r.URL.Path, "/assets/") {
				h.Set("Cache-Control", "public, max-age=31536000, immutable")
			}
			body := f.raw
			if f.br != nil || f.gzip != nil {
				h.Set("Vary", "Accept-Encoding")
				switch enc := encoding(r.Header.Get("Accept-Encoding")); {
				case enc == "br" && f.br != nil:
					body = f.br
					h.Set("Content-Encoding", "br")
				case (enc == "gzip" || enc == "br") && f.gzip != nil:
					body = f.gzip
					h.Set("Content-Encoding", "gzip")
				}
			}
			if r.Header.Get("If-None-Match") == f.etag {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			h.Set("Content-Length", strconv.Itoa(len(body)))
			if r.Method == http.MethodHead {
				return
			}
			_, _ = w.Write(body)
			return
		}

		out := r.Clone(r.Context())
		out.RequestURI = ""
		out.URL.Scheme = "http"
		out.URL.Host = r.Host
		for name := range hopHeaders {
			out.Header.Del(name)
		}
		if ip, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
			out.Header.Set("X-Forwarded-For", ip)
		}
		res, err := transport.RoundTrip(out)
		if err != nil {
			http.Error(w, "upstream unavailable", http.StatusBadGateway)
			return
		}
		defer res.Body.Close()
		h := w.Header()
		for name, values := range res.Header {
			if !hopHeaders[name] {
				h[name] = values
			}
		}
		enc := ""
		if *compress && r.Method != http.MethodHead && res.Header.Get("Content-Encoding") == "" && res.Header.Get("Content-Range") == "" &&
			compressible(res.Header.Get("Content-Type")) && !strings.Contains(res.Header.Get("Cache-Control"), "no-transform") {
			if n, err := strconv.Atoi(res.Header.Get("Content-Length")); err != nil || n >= 1024 {
				enc = encoding(r.Header.Get("Accept-Encoding"))
			}
			h.Add("Vary", "Accept-Encoding")
		}
		var cw flushWriter
		switch enc {
		case "gzip":
			g := gzipPool.Get().(*gzip.Writer)
			g.Reset(w)
			defer func() { _ = g.Close(); gzipPool.Put(g) }()
			cw = g
		case "br":
			b := brPool.Get().(*brotli.Writer)
			b.Reset(w)
			defer func() { _ = b.Close(); brPool.Put(b) }()
			cw = b
		}
		if cw != nil {
			h.Del("Content-Length")
			h.Del("Accept-Ranges")
			h.Set("Content-Encoding", enc)
		}
		w.WriteHeader(res.StatusCode)
		flusher, _ := w.(http.Flusher)
		buf := make([]byte, 32*1024)
		for {
			n, err := res.Body.Read(buf)
			if n > 0 {
				if cw != nil {
					_, _ = cw.Write(buf[:n])
					_ = cw.Flush()
				} else {
					_, _ = w.Write(buf[:n])
				}
				if flusher != nil {
					flusher.Flush()
				}
			}
			if err != nil {
				break
			}
		}
	})

	log.Printf("front: %d static files, listening on %s, upstream %s", len(files), *listen, *upstream)
	server := &http.Server{Addr: *listen, Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	log.Fatal(server.ListenAndServe())
}


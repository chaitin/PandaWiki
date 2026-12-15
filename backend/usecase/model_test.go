package usecase

import (
	"context"
	"errors"
	"log/slog"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/chaitin/panda-wiki/consts"
	"github.com/chaitin/panda-wiki/domain"
	"github.com/chaitin/panda-wiki/log"
	repopg "github.com/chaitin/panda-wiki/repo/pg"
	storepg "github.com/chaitin/panda-wiki/store/pg"
	"github.com/chaitin/panda-wiki/store/rag"
)

type embeddingRAGStub struct {
	rag.RAGService
	current  *domain.Model
	readErr  error
	writeErr error
	writes   []*domain.Model
	created  int
	deleted  []string
}

func (r *embeddingRAGStub) GetDefaultEmbeddingModel(context.Context) (*domain.Model, error) {
	return r.current, r.readErr
}
func (r *embeddingRAGStub) UpsertModel(_ context.Context, m *domain.Model) error {
	if r.writeErr != nil {
		return r.writeErr
	}
	r.writes = append(r.writes, m)
	if m.Type == domain.ModelTypeEmbedding {
		r.current = m
	}
	return nil
}

func (r *embeddingRAGStub) CreateKnowledgeBase(context.Context) (string, error) {
	r.created++
	if r.created == 1 {
		return "first-dataset", nil
	}
	return "second-dataset", nil
}

func (r *embeddingRAGStub) DeleteKnowledgeBase(_ context.Context, id string) error {
	// raglite 删除不存在的 dataset 也返回成功。
	r.deleted = append(r.deleted, id)
	return nil
}

func TestEmbeddingModelChanged(t *testing.T) {
	base := domain.Model{Model: "bge-m3", Provider: domain.ModelProviderBrandBaiZhiCloud, BaseURL: consts.AutoModeBaseURL}
	for _, tc := range []struct {
		name   string
		change func(*domain.Model)
		want   bool
	}{
		{"same", func(m *domain.Model) {}, false},
		{"credentials", func(m *domain.Model) { m.APIKey = "rotated"; m.APIHeader = "new-auth" }, false},
		{"metadata", func(m *domain.Model) {
			m.ID = "new-id"
			m.IsActive = true
			m.TotalTokens = 123
			m.Parameters.MaxTokens = 1000
		}, false},
		{"trailing slash", func(m *domain.Model) { m.BaseURL += "/" }, false},
		{"model", func(m *domain.Model) { m.Model = "other-embedding" }, true},
		{"provider", func(m *domain.Model) { m.Provider = domain.ModelProviderBaiZhiCloudModelStore }, true},
		{"endpoint", func(m *domain.Model) { m.BaseURL = "https://other.example/v1" }, true},
		{"api version", func(m *domain.Model) { m.APIVersion = "new-version" }, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			next := base
			tc.change(&next)
			if got := embeddingModelChanged(&base, &next); got != tc.want {
				t.Fatalf("changed=%v, want %v", got, tc.want)
			}
		})
	}
	if embeddingModelChanged(nil, &base) {
		t.Fatal("initial configuration must not rebuild")
	}
}

// 模拟首次删除旧 dataset 后写入新 ID 失败，后续保存复用已持久化的配置。
func modelTestUsecase(t *testing.T, r *embeddingRAGStub, mode string, manual domain.Model) (*ModelUsecase, *int, *gorm.DB, error) {
	t.Helper()
	db, err := gorm.Open(postgres.Open("host=localhost dbname=unused"), &gorm.Config{DisableAutomaticPing: true, SkipDefaultTransaction: true})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	rebuilds := new(int)
	stop := errors.New("dataset id update failed")
	datasetID := "old-dataset"
	initialized := false
	value := `{"mode":"` + mode + `","is_manual_embedding_updated":true}`
	if err := db.Callback().Update().Replace("gorm:update", func(tx *gorm.DB) {
		updates := tx.Statement.Dest.(map[string]any)
		if id, ok := updates["dataset_id"]; ok {
			*rebuilds++
			if *rebuilds == 1 {
				_ = tx.AddError(stop)
				return
			}
			datasetID = id.(string)
		} else {
			value = updates["value"].(string)
		}
		tx.RowsAffected = 1
	}); err != nil {
		t.Fatal(err)
	}

	if err := db.Callback().Query().Replace("gorm:query", func(tx *gorm.DB) {
		switch dest := tx.Statement.Dest.(type) {
		case *domain.SystemSetting:
			dest.Value = []byte(value)
		case *domain.Model:
			*dest = manual
			where := tx.Statement.Clauses["WHERE"].Expression.(clause.Where)
			dest.Type = where.Exprs[0].(clause.Expr).Vars[0].(domain.ModelType)
		case *[]*domain.KnowledgeBaseListItem:
			if initialized {
				*dest = []*domain.KnowledgeBaseListItem{{ID: "kb", DatasetID: datasetID}}
			}
		default:
			t.Fatalf("unexpected query destination %T", dest)
		}
		tx.RowsAffected = 1
	}); err != nil {
		t.Fatal(err)
	}
	logger := &log.Logger{Logger: slog.Default()}
	store := &storepg.DB{DB: db}
	kb := repopg.NewKnowledgeBaseRepository(store, nil, logger, r)
	initialized = true

	u := &ModelUsecase{ragStore: r, logger: logger, kbRepo: kb, modelRepo: repopg.NewModelRepository(store, logger), systemSettingRepo: repopg.NewSystemSettingRepo(store, logger)}
	return u, rebuilds, db, stop
}

func TestUpdateRAGModelsOnlyRebuildsChangedEmbedding(t *testing.T) {
	auto := domain.Model{Model: string(consts.AutoModeDefaultEmbeddingModel), Provider: domain.ModelProviderBrandBaiZhiCloud, BaseURL: consts.AutoModeBaseURL, Type: domain.ModelTypeEmbedding, IsActive: true}
	for _, tc := range []struct {
		name, mode string
		current    *domain.Model
		target     domain.Model
		want       int
	}{
		{"auto save chat or key", "auto", &auto, auto, 0},
		{"manual to auto same embedding", "auto", &auto, auto, 0},
		{"auto to manual same embedding", "manual", &auto, auto, 0},
		{"manual save ignores stale dirty flag", "manual", &auto, auto, 0},
		{"initial auto configuration", "auto", nil, auto, 0},
		{"switch manual embedding", "manual", &auto, domain.Model{Model: "new-embedding", Type: domain.ModelTypeEmbedding, IsActive: true}, 1},
		{"switch to auto embedding", "auto", &domain.Model{Model: "old-embedding", Type: domain.ModelTypeEmbedding}, auto, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := &embeddingRAGStub{current: tc.current}
			u, count, _, stop := modelTestUsecase(t, r, tc.mode, tc.target)
			err := u.updateRAGModelsByMode(context.Background(), tc.mode, "rotated-key", domain.ModelProviderBrandBaiZhiCloud)
			if tc.want == 1 {
				if !errors.Is(err, stop) {
					t.Fatalf("expected rebuild entry, got %v", err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
			if *count != tc.want {
				t.Fatalf("rebuilds=%d want=%d", *count, tc.want)
			}
		})
	}
}

func TestSyncEmbeddingFailuresDoNotRebuild(t *testing.T) {
	failure := errors.New("RAG unavailable")
	for _, readFailure := range []bool{true, false} {
		r := &embeddingRAGStub{current: &domain.Model{Model: "old"}}
		if readFailure {
			r.readErr = failure
		} else {
			r.writeErr = failure
		}
		u, _, _, _ := modelTestUsecase(t, r, "manual", domain.Model{})
		if err := u.syncEmbeddingModel(context.Background(), &domain.Model{Model: "new"}); !errors.Is(err, failure) {
			t.Fatalf("error=%v", err)
		}
		if len(r.writes) != 0 {
			t.Fatal("failed synchronization must not write")
		}
	}
}

func TestEditingManualEmbeddingInAutoModeDoesNotSync(t *testing.T) {
	r := &embeddingRAGStub{}
	u, count, _, _ := modelTestUsecase(t, r, "auto", domain.Model{})
	if err := u.syncManualEmbeddingModel(context.Background(), &domain.Model{Model: "new", Type: domain.ModelTypeEmbedding}); err != nil {
		t.Fatal(err)
	}
	if len(r.writes) != 0 || *count != 0 {
		t.Fatal("inactive manual configuration must not change RAG or rebuild")
	}
}

type rebuildQueueStub struct {
	requests []*domain.NodeReleaseVectorRequest
}

func (q *rebuildQueueStub) TraverseNodesByCursor(_ context.Context, visit func(*domain.NodeRelease) error) error {
	for _, id := range []string{"first", "second"} {
		if err := visit(&domain.NodeRelease{ID: id, KBID: "kb"}); err != nil {
			return err
		}
	}
	return nil
}

func (q *rebuildQueueStub) AsyncUpdateNodeReleaseVector(_ context.Context, requests []*domain.NodeReleaseVectorRequest) error {
	q.requests = append(q.requests, requests...)
	if len(q.requests) == 2 {
		return errors.New("queue unavailable")
	}
	return nil
}

func TestEmbeddingRebuildResumesOnRepeatedSave(t *testing.T) {
	ctx := context.Background()
	r := &embeddingRAGStub{current: &domain.Model{Model: "old", Type: domain.ModelTypeEmbedding}}
	target := domain.Model{Model: "new", Type: domain.ModelTypeEmbedding, IsActive: true}
	u, count, _, stop := modelTestUsecase(t, r, "manual", target)
	queue := &rebuildQueueStub{}
	u.nodeRepo, u.ragRepo = queue, queue
	save := func() error { return u.SwitchMode(ctx, &domain.SwitchModeReq{Mode: "manual"}) }
	if err := save(); !errors.Is(err, stop) {
		t.Fatalf("expected dataset failure, got %v", err)
	}
	state, err := u.loadModelSetting(ctx)
	if err != nil || state.Rebuild == nil || state.Rebuild.DatasetsReady || state.Rebuild.RequestID == "" {
		t.Fatalf("missing dataset checkpoint: %+v, %v", state, err)
	}
	id := state.Rebuild.RequestID
	if err := save(); err == nil || len(queue.requests) != 2 {
		t.Fatalf("expected partial publish, got %v", err)
	}
	state, err = u.loadModelSetting(ctx)
	if err != nil || state.Rebuild == nil || !state.Rebuild.DatasetsReady {
		t.Fatalf("missing publish checkpoint: %+v, %v", state, err)
	}
	if err := save(); err != nil {
		t.Fatal(err)
	}
	state, err = u.loadModelSetting(ctx)
	if err != nil || state.Rebuild != nil {
		t.Fatalf("rebuild not cleared: %+v, %v", state, err)
	}
	if err := save(); err != nil {
		t.Fatal(err)
	}
	if r.created != 2 || len(r.deleted) != 2 || r.deleted[0] != "old-dataset" || r.deleted[1] != "old-dataset" {
		t.Fatalf("unexpected dataset replacement: created=%d deleted=%v", r.created, r.deleted)
	}
	if *count != 2 || len(queue.requests) != 4 {
		t.Fatalf("dataset attempts=%d requests=%d", *count, len(queue.requests))
	}
	for _, req := range queue.requests {
		if req.RequestID != id || !req.Force {
			t.Fatalf("incorrect retry: %+v", req)
		}
	}
}

func TestEmbeddingCheckpointWriteFailureBlocksSync(t *testing.T) {
	r := &embeddingRAGStub{current: &domain.Model{Model: "old"}}
	u, count, db, _ := modelTestUsecase(t, r, "manual", domain.Model{})
	if err := db.Callback().Update().Replace("gorm:update", func(tx *gorm.DB) { tx.RowsAffected = 0 }); err != nil {
		t.Fatal(err)
	}
	err := u.syncManualEmbeddingModel(context.Background(), &domain.Model{Type: domain.ModelTypeEmbedding, Model: "new"})
	if !errors.Is(err, gorm.ErrRecordNotFound) || len(r.writes) != 0 || *count != 0 {
		t.Fatalf("err=%v writes=%d rebuilds=%d", err, len(r.writes), *count)
	}
}

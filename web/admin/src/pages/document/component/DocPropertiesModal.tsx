import Card from '@/components/Card';
import DragTree from '@/components/Drag/DragTree';
import { Form, FormItem } from '@/pages/setting/component/Common';
import { putApiV1NodeDetail } from '@/request/Node';
import {
  getApiV1NodePermission,
  patchApiV1NodePermissionEdit,
} from '@/request/NodePermission';
import {
  createNodeSummaryStream,
  subscribeNodeSummaryStream,
  type StreamSummaryEvent,
} from '@/request/nodeStream';
import { getApiProV1AuthGroupList } from '@/request/pro/AuthGroup';
import { GithubComChaitinPandaWikiProApiAuthV1AuthGroupListItem } from '@/request/pro/types';
import {
  ConstsNodeAccessPerm,
  DomainNodeListItemResp,
  DomainNodeType,
} from '@/request/types';
import { useAppSelector } from '@/store';
import { convertToTree } from '@/utils/drag';
import { filterEmptyFolders } from '@/utils/tree';
import { Icon, Modal, message } from '@ctzhian/ui';
import {
  Autocomplete,
  Box,
  Button,
  FormControlLabel,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  styled,
} from '@mui/material';
import dayjs from 'dayjs';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { BUSINESS_VERSION_PERMISSION } from '@/constant/version';
import { VersionCanUse } from '@/components/VersionMask';
import { IconShuaxin } from '@panda-wiki/icons';
import SSEClient from '@/utils/fetch';

interface DocPropertiesModalProps {
  open: boolean;
  onCancel: () => void;
  onOk: () => void;
  isBatch?: boolean;
  data: DomainNodeListItemResp[];
}

const StyledText = styled('div')(({ theme }) => ({
  color: theme.palette.text.secondary,
  fontSize: 16,
}));

const PER_OPTIONS = [
  {
    label: '完全开放',
    value: ConstsNodeAccessPerm.NodeAccessPermOpen,
  },
  {
    label: (
      <Stack direction={'row'} alignItems={'center'}>
        <span>部分开放</span>
        <VersionCanUse permission={BUSINESS_VERSION_PERMISSION} />
      </Stack>
    ),
    value: ConstsNodeAccessPerm.NodeAccessPermPartial,
  },
  {
    label: '完全禁止',
    value: ConstsNodeAccessPerm.NodeAccessPermClosed,
  },
];

const DocPropertiesModal = ({
  open,
  onCancel,
  data,
  onOk,
  isBatch = false,
}: DocPropertiesModalProps) => {
  const isFolder = !isBatch && data[0]?.type === DomainNodeType.NodeTypeFolder;
  const { kb_id, nav_id, license } = useAppSelector(state => state.config);
  const [loading, setLoading] = useState(false);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const sseClientRef = useRef<SSEClient<StreamSummaryEvent> | null>(null);
  const [userGroups, setUserGroups] = useState<
    GithubComChaitinPandaWikiProApiAuthV1AuthGroupListItem[]
  >([]);
  const {
    control,
    handleSubmit,
    setValue,
    reset,
    formState: { errors },
    watch,
  } = useForm({
    defaultValues: {
      name: '',
      answerable: null as ConstsNodeAccessPerm | null,
      visitable: null as ConstsNodeAccessPerm | null,
      visible: null as ConstsNodeAccessPerm | null,
      summary: '',
      answerable_groups:
        [] as GithubComChaitinPandaWikiProApiAuthV1AuthGroupListItem[],
      visitable_groups:
        [] as GithubComChaitinPandaWikiProApiAuthV1AuthGroupListItem[],
      visible_groups:
        [] as GithubComChaitinPandaWikiProApiAuthV1AuthGroupListItem[],
    },
  });

  const watchAnswerable = watch('answerable');
  const watchVisitable = watch('visitable');
  const watchVisible = watch('visible');

  const onGenerateSummary = () => {
    setSummaryLoading(true);
    let nextSummary = '';
    sseClientRef.current?.unsubscribe();
    sseClientRef.current = createNodeSummaryStream({
      onComplete: () => setSummaryLoading(false),
      onError: error => {
        setSummaryLoading(false);
        message.error(error.message || '生成摘要失败');
      },
    });
    setValue('summary', '');
    subscribeNodeSummaryStream(
      sseClientRef.current,
      {
        ids: [data[0].id!],
        kb_id: kb_id!,
      },
      event => {
        if (event.type === 'data') {
          nextSummary += event.content || '';
          setValue('summary', nextSummary);
          return;
        }
        if (event.type === 'error') {
          setSummaryLoading(false);
          message.error(event.content || event.error || '生成摘要失败');
          sseClientRef.current?.unsubscribe();
        }
      },
    );
  };

  const onSubmit = handleSubmit(values => {
    Promise.all([
      patchApiV1NodePermissionEdit({
        kb_id: kb_id!,
        ids: data.map(item => item.id!),
        permissions: {
          answerable: values.answerable as ConstsNodeAccessPerm,
          visitable: values.visitable as ConstsNodeAccessPerm,
          visible: values.visible as ConstsNodeAccessPerm,
        },
        answerable_groups: isBusiness
          ? values.answerable_groups.map(item => item.id!)
          : undefined,
        visitable_groups: isBusiness
          ? values.visitable_groups.map(item => item.id!)
          : undefined,
        visible_groups: isBusiness
          ? values.visible_groups.map(item => item.id!)
          : undefined,
      }),

      !isBatch && !isFolder
        ? putApiV1NodeDetail({
            id: data[0].id!,
            name: values.name,
            summary: values.summary,
            kb_id: kb_id!,
            nav_id: data[0].nav_id || nav_id || '',
          })
        : undefined,
    ]).then(() => {
      message.success('编辑成功');
      onOk();
    });
  });

  const isBusiness = useMemo(() => {
    return BUSINESS_VERSION_PERMISSION.includes(license.edition!);
  }, [license]);

  const tree = isBatch
    ? convertToTree(data)
    : filterEmptyFolders(convertToTree(data));

  const batchFolderCount = data.filter(
    item => item.type === DomainNodeType.NodeTypeFolder,
  ).length;
  const batchDocumentCount = data.filter(
    item => item.type === DomainNodeType.NodeTypeDocument,
  ).length;

  useEffect(() => {
    if (open && data) {
      if (isBusiness) {
        getApiProV1AuthGroupList({
          kb_id: kb_id!,
          page: 1,
          per_page: 9999,
        }).then(res => {
          setUserGroups(res.list || []);
        });
      }
      if (isBatch) return;
      setValue('name', data[0].name!);
      setValue('summary', data[0].summary!);
      getApiV1NodePermission({
        kb_id: kb_id!,
        id: data[0].id!,
      }).then(res => {
        const permissions = res.permissions!;
        if (permissions) {
          setValue('answerable', permissions.answerable!);
          setValue('visitable', permissions.visitable!);
          setValue('visible', permissions.visible!);
        }
        setValue(
          'answerable_groups',
          (res.answerable_groups || []).map((item: any) => ({
            id: item.auth_group_id,
            path: item.path || item.name,
          })),
        );
        setValue(
          'visitable_groups',
          (res.visitable_groups || []).map((item: any) => ({
            id: item.auth_group_id,
            path: item.path || item.name,
          })),
        );
        setValue(
          'visible_groups',
          (res.visible_groups || []).map((item: any) => ({
            id: item.auth_group_id,
            path: item.path || item.name,
          })),
        );
      });
    }
  }, [open, data, isBusiness]);

  useEffect(() => {
    if (!open) {
      reset();
    }
  }, [open]);

  useEffect(() => {
    return () => {
      sseClientRef.current?.unsubscribe();
    };
  }, []);

  return (
    <Modal
      title={isBatch ? '批量设置权限' : isFolder ? '文件夹权限' : '文档属性'}
      open={open}
      onCancel={() => {
        sseClientRef.current?.unsubscribe();
        onCancel();
      }}
      width={700}
      okButtonProps={{
        loading: loading,
      }}
      onOk={onSubmit}
    >
      {isBatch && (
        <>
          <Box sx={{ fontSize: 14, mb: 1, color: 'text.secondary' }}>
            已选中
            <Box
              component={'span'}
              sx={{ fontWeight: 700, color: 'primary.main', px: 0.5 }}
            >
              {batchFolderCount}
            </Box>
            个文件夹、
            <Box
              component={'span'}
              sx={{ fontWeight: 700, color: 'primary.main', px: 0.5 }}
            >
              {batchDocumentCount}
            </Box>
            个文档，设置权限
          </Box>
          {batchFolderCount > 0 && (
            <Box sx={{ fontSize: 13, mb: 1, color: 'text.tertiary' }}>
              文件夹自身及其子文档的权限会一并更新。
            </Box>
          )}
          <Card
            sx={{
              p: 2,
              maxHeight: '300px',
              overflowY: 'auto',
              bgcolor: 'background.paper3',
              '& .dndkit-drag-handle': {
                top: '-2px !important',
              },
            }}
          >
            <DragTree data={tree} readOnly={true} supportSelect={false} />
          </Card>
        </>
      )}

      <Form labelWidth={100} gap={3}>
        {!isBatch && (
          <>
            <FormItem label={isFolder ? '文件夹名称' : '文档名称'} required>
              <Controller
                name='name'
                control={control}
                rules={{
                  required: `${isFolder ? '文件夹' : '文档'}名称不能为空`,
                }}
                render={({ field }) => (
                  <TextField
                    {...field}
                    fullWidth
                    error={!!errors.name}
                    helperText={errors.name?.message as string}
                    disabled={isFolder}
                  />
                )}
              />
            </FormItem>
            <FormItem label='创建时间'>
              <StyledText>
                {data?.[0]?.created_at
                  ? dayjs(data[0].created_at).format('YYYY-MM-DD HH:mm:ss')
                  : '-'}
              </StyledText>
            </FormItem>
            <FormItem label='创建者'>
              <StyledText>{data?.[0]?.creator}</StyledText>
            </FormItem>
            <FormItem label='修改时间'>
              <StyledText>
                {data?.[0]?.updated_at
                  ? dayjs(data[0].updated_at).format('YYYY-MM-DD HH:mm:ss')
                  : '-'}
              </StyledText>
            </FormItem>
            <FormItem label='修改者'>
              <StyledText>{data?.[0]?.editor}</StyledText>
            </FormItem>
          </>
        )}
        <FormItem label='可被问答' sx={{ mt: isBatch ? 2 : 0 }}>
          <Controller
            name='answerable'
            control={control}
            render={({ field }) => (
              <RadioGroup row {...field} sx={{ gap: 2 }}>
                {PER_OPTIONS.map(option => (
                  <FormControlLabel
                    key={option.value}
                    value={option.value}
                    control={<Radio size='small' />}
                    label={option.label}
                    disabled={
                      !isBusiness &&
                      option.value ===
                        ConstsNodeAccessPerm.NodeAccessPermPartial
                    }
                  />
                ))}
              </RadioGroup>
            )}
          />
        </FormItem>
        {watchAnswerable === ConstsNodeAccessPerm.NodeAccessPermPartial && (
          <FormItem label=' '>
            <Controller
              name='answerable_groups'
              control={control}
              render={({ field }) => (
                <Autocomplete
                  {...field}
                  fullWidth
                  multiple
                  options={userGroups}
                  getOptionLabel={option => option.path!}
                  onChange={(_, value) => {
                    field.onChange(value);
                  }}
                  isOptionEqualToValue={(option, value) =>
                    option.id === value.id
                  }
                  renderInput={params => (
                    <TextField {...params} placeholder='可被问答的用户组' />
                  )}
                />
              )}
            />
          </FormItem>
        )}

        <FormItem label='可被访问'>
          <Controller
            name='visitable'
            control={control}
            render={({ field }) => (
              <RadioGroup row {...field} sx={{ gap: 2 }}>
                {PER_OPTIONS.map(option => (
                  <FormControlLabel
                    key={option.value}
                    value={option.value}
                    control={<Radio size='small' />}
                    label={option.label}
                    disabled={
                      !isBusiness &&
                      option.value ===
                        ConstsNodeAccessPerm.NodeAccessPermPartial
                    }
                  />
                ))}
              </RadioGroup>
            )}
          />
        </FormItem>
        {watchVisitable === ConstsNodeAccessPerm.NodeAccessPermPartial && (
          <FormItem label=' '>
            <Controller
              name='visitable_groups'
              control={control}
              render={({ field }) => (
                <Autocomplete
                  {...field}
                  fullWidth
                  multiple
                  options={userGroups}
                  getOptionLabel={option => option.path!}
                  onChange={(_, value) => {
                    field.onChange(value);
                  }}
                  isOptionEqualToValue={(option, value) =>
                    option.id === value.id
                  }
                  renderInput={params => (
                    <TextField {...params} placeholder='可被访问的用户组' />
                  )}
                />
              )}
            />
          </FormItem>
        )}

        <FormItem label='导航内可见'>
          <Controller
            name='visible'
            control={control}
            render={({ field }) => (
              <RadioGroup row {...field} sx={{ gap: 2 }}>
                {PER_OPTIONS.map(option => (
                  <FormControlLabel
                    key={option.value}
                    value={option.value}
                    control={<Radio size='small' />}
                    label={option.label}
                    disabled={
                      !isBusiness &&
                      option.value ===
                        ConstsNodeAccessPerm.NodeAccessPermPartial
                    }
                  />
                ))}
              </RadioGroup>
            )}
          />
        </FormItem>
        {watchVisible === ConstsNodeAccessPerm.NodeAccessPermPartial && (
          <FormItem label=' '>
            <Controller
              name='visible_groups'
              control={control}
              render={({ field }) => (
                <Autocomplete
                  {...field}
                  fullWidth
                  multiple
                  options={userGroups}
                  getOptionLabel={option => option.path!}
                  onChange={(_, value) => {
                    field.onChange(value);
                  }}
                  isOptionEqualToValue={(option, value) =>
                    option.id === value.id
                  }
                  renderInput={params => (
                    <TextField {...params} placeholder='导航内可见的用户组' />
                  )}
                />
              )}
            />
          </FormItem>
        )}

        {!isBatch && !isFolder && (
          <FormItem label='内容摘要' sx={{ alignItems: 'flex-start' }}>
            <Controller
              name='summary'
              control={control}
              render={({ field }) => (
                <Stack sx={{ flex: 1 }} alignItems='flex-start'>
                  <TextField
                    {...field}
                    fullWidth
                    error={!!errors.name}
                    helperText={errors.name?.message as string}
                    multiline
                    minRows={4}
                  />
                  <Button
                    sx={{ minWidth: 'auto', mt: 1 }}
                    onClick={onGenerateSummary}
                    disabled={loading || summaryLoading}
                    startIcon={
                      <IconShuaxin
                        sx={{
                          fontSize: '16px !important',
                          ...(summaryLoading
                            ? { animation: 'loadingRotate 1s linear infinite' }
                            : {}),
                        }}
                      />
                    }
                  >
                    AI 生成
                  </Button>
                </Stack>
              )}
            />
          </FormItem>
        )}
      </Form>
    </Modal>
  );
};

export default DocPropertiesModal;
